// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// IntegrationService - PostgreSQL-backed integration configuration management
// Provides CRUD operations for integration connection properties
// Supports multiple accounts per integration via account_id

import { normalizeVaultCredentialValues, type VaultCredentialReadResult } from './vaultCredentialSchema';
import { usesContainerVaultAuthority, type BrokerIntegrationMetadataResponse, configuredVaultBrokerProvider } from '../../vault-broker';
import { IntegrationValueModel } from '../database/models/IntegrationValueModel';
import { getSelectBoxProvider, type SelectOption } from '../integrations/select_box';
import type { ToolExecutionContext } from '../tools/executionContext';

const DEFAULT_ACCOUNT_ID = 'default';
const INTEGRATION_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

export interface IntegrationValue {
  value_id:       number;
  integration_id: string;
  account_id:     string;
  property:       string;
  value:          string;
  is_default:     boolean;
  created_at:     Date;
  updated_at:     Date;
}

export interface IntegrationValueInput {
  integration_id: string;
  account_id?:    string;
  property:       string;
  value:          string;
}

/** Metadata-only signal for a successful integration credential mutation. */
export interface IntegrationCredentialChange {
  integrationId: string;
  accountId: string;
  property: string;
}

/** Main-process lifecycle signal for an isolated integration editor view. */
export interface IntegrationVaultViewChange {
  integrationId: string;
  accountId?: string;
  viewId: string;
  action: 'opened' | 'hidden';
}

export interface IntegrationConnectionStatus {
  integration_id: string;
  account_id:     string;
  connected:      boolean;
  connected_at?:  Date;
  last_sync_at?:  Date;
}

export interface IntegrationAccount {
  integration_id: string;
  account_id:     string;
  label:          string;
  active:         boolean;
  connected:      boolean;
  credentialRequired?: boolean;
  humanItem?:      boolean;
  connected_at?:  Date;
}

interface MetadataReadOptions { strict?: boolean; agentContext?: ToolExecutionContext }
interface AccountListOptions extends MetadataReadOptions { audience?: 'agent' }

// Special properties that are not shown in forms
const SYSTEM_PROPERTIES = ['connection_status', 'connected_at', 'last_sync_at', 'account_label'];
const LOCAL_METADATA_PROPERTIES = new Set([
  ...SYSTEM_PROPERTIES,
  'base_url',
  'server_url',
  'gateway_url',
  'provider',
  'provider_id',
  'model',
  'workspace_id',
  'region',
  'plan',
  'llm_access',
  'client_id',
  'oauth_client_id',
  'expires_at',
  'token_type',
  'scope',
]);
type IntegrationValueCallback = (value: IntegrationValue, action: 'created' | 'updated' | 'deleted') => void;
type IntegrationCredentialChangeCallback = (change: IntegrationCredentialChange) => void;
type IntegrationVaultViewChangeCallback = (change: IntegrationVaultViewChange) => void;

let integrationServiceInstance: IntegrationService | null = null;

export function getIntegrationService(): IntegrationService {
  if (!integrationServiceInstance) {
    integrationServiceInstance = new IntegrationService();
  }
  return integrationServiceInstance;
}

export class IntegrationService {
  private initialized = false;
  private valueCallbacks: IntegrationValueCallback[] = [];
  private readonly credentialChangeCallbacks = new Set<IntegrationCredentialChangeCallback>();
  private readonly vaultViewChangeCallbacks = new Set<IntegrationVaultViewChangeCallback>();
  private readonly activeVaultViews = new Map<string, IntegrationVaultViewChange>();
  private readonly activeAccountCache = new Map<string, { accountId: string; expiresAt: number }>();
  private readonly activeAccountInflight = new Map<string, Promise<string>>();

  private implicitAccountId(metadata: BrokerIntegrationMetadataResponse, integrationId: string): string | undefined {
    const activeAccountId = metadata.activeAccountId;
    const activeAccount = typeof activeAccountId === 'string'
      ? metadata.accounts.find(account => account.accountId === activeAccountId)
      : undefined;
    if (typeof activeAccountId === 'string' && activeAccountId && activeAccount?.accountId === activeAccountId) {
      return activeAccountId;
    }
    // Website logins have no shared default unless Vault names one: never manufacture it from the
    // first visible row (that row may be limited to named agents).
    if (integrationId === 'website') return undefined;
    return metadata.accounts.find(account => account.humanItem !== true)?.accountId;
  }

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    console.log('[IntegrationService] Initializing...');
    this.initialized = true;
    console.log('[IntegrationService] Initialized');
  }

  onValueChange(callback: IntegrationValueCallback): void {
    this.valueCallbacks.push(callback);
  }

  /** Subscribe to credential writes without exposing credential values to the listener. */
  onCredentialChange(callback: IntegrationCredentialChangeCallback): () => void {
    this.credentialChangeCallbacks.add(callback);
    return () => this.credentialChangeCallbacks.delete(callback);
  }

  /** Publish a completed write from a broker-backed UI or agent-tool path. */
  notifyCredentialChange(integrationId: string, accountId: string, property: string): void {
    const change = { integrationId: integrationId.trim(), accountId: accountId.trim(), property: property.trim() };
    if (!change.integrationId || !change.accountId || !change.property) return;
    for (const callback of this.credentialChangeCallbacks) {
      try { callback(change) }
      catch { /* One observer must not make a successful Vault write look like a failure. */ }
    }
  }

  /** Publishes only property names for account writes; the values remain in Vault. */
  notifyCredentialChanges(integrationId: string, accountId: string, properties: Iterable<string>): void {
    for (const property of new Set(properties)) this.notifyCredentialChange(integrationId, accountId, property);
  }

  /** Signal isolated Vault editor lifecycle without crossing credential values. */
  onVaultViewChange(callback: IntegrationVaultViewChangeCallback): () => void {
    this.vaultViewChangeCallbacks.add(callback);
    return () => this.vaultViewChangeCallbacks.delete(callback);
  }

  notifyVaultViewChange(change: IntegrationVaultViewChange): void {
    const integrationId = change.integrationId.trim();
    const viewId = change.viewId.trim();
    const accountId = change.accountId?.trim();
    if (!integrationId || !viewId || (change.action !== 'opened' && change.action !== 'hidden')) return;
    const signal: IntegrationVaultViewChange = {
      integrationId,
      viewId,
      action: change.action,
      ...(accountId ? { accountId } : {}),
    };
    if (signal.action === 'opened') this.activeVaultViews.set(viewId, signal);
    else this.activeVaultViews.delete(viewId);
    for (const callback of this.vaultViewChangeCallbacks) {
      try { callback(signal) }
      catch { /* One observer must not affect isolated Vault view lifecycle. */ }
    }
  }

  getActiveVaultViews(integrationId?: string): IntegrationVaultViewChange[] {
    return [...this.activeVaultViews.values()].filter(view => !integrationId || view.integrationId === integrationId);
  }

  /** Vault item revision is a non-secret change marker when credential plaintext is not readable. */
  async getIntegrationAccountRevision(integrationId: string, accountId: string): Promise<number | undefined> {
    if (!usesContainerVaultAuthority()) return undefined;
    const metadata = await this.getLocalMetadata(integrationId, accountId);
    const revision = metadata.accounts.find(account => account.accountId === accountId)?.revision;
    return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0 ? revision : undefined;
  }

  private notifyValueChange(value: IntegrationValue, action: 'created' | 'updated' | 'deleted'): void {
    this.notifyCredentialChange(value.integration_id, value.account_id, value.property);
    for (const callback of this.valueCallbacks) {
      try {
        callback(value, action);
      } catch (err) {
        console.warn('[IntegrationService] Value callback error:', err);
      }
    }

    // Notify the main process when running in the renderer, so main-process
    // subscribers (e.g. gateway lobby reconnect) see the change too.
    try {
      if (typeof process !== 'undefined' && process.type === 'renderer') {
        const { ipcRenderer } = require('electron');
        ipcRenderer.send('integration-value-changed', {
          integration_id: value.integration_id,
          account_id:     value.account_id,
          property:       value.property,
          action,
        });
      }
    } catch { /* not in renderer or ipc unavailable */ }
  }

  private modelToValue(model: IntegrationValueModel): IntegrationValue {
    return {
      value_id:       model.attributes.value_id!,
      integration_id: model.attributes.integration_id!,
      account_id:     (model.attributes.account_id!) || DEFAULT_ACCOUNT_ID,
      property:       model.attributes.property!,
      value:          model.attributes.value!,
      is_default:     !!model.attributes.is_default,
      created_at:     model.attributes.created_at!,
      updated_at:     model.attributes.updated_at!,
    };
  }

  private isRendererProcess(): boolean {
    return typeof process !== 'undefined' && process.type === 'renderer';
  }

  private validateLocalMetadataIds(integrationId: string, accountId?: string): void {
    if (!INTEGRATION_ID_PATTERN.test(integrationId)) {
      throw new Error('Invalid integration identifier');
    }
    if (accountId !== undefined && !ACCOUNT_ID_PATTERN.test(accountId)) {
      throw new Error('Invalid integration account identifier');
    }
  }

  /**
   * Renderer code has no vault service identity. It may only use the narrow,
   * metadata-only main-process IPC surface; main/tools call the broker directly.
   */
  private async getLocalMetadata(
    integrationId: string,
    accountId?: string,
    _agentContext?: ToolExecutionContext,
  ): Promise<BrokerIntegrationMetadataResponse> {
    this.validateLocalMetadataIds(integrationId, accountId);
    if (this.isRendererProcess()) {
      const { ipcRenderer } = require('electron');
      return ipcRenderer.invoke('vault:integration-metadata', { integrationId, accountId });
    }
    return configuredVaultBrokerProvider.requireConfiguredCredentialBroker().integrationMetadata(integrationId, accountId);
  }

  private async setLocalActiveAccount(
    integrationId: string,
    accountId: string,
  ): Promise<BrokerIntegrationMetadataResponse> {
    this.validateLocalMetadataIds(integrationId, accountId);
    if (this.isRendererProcess()) {
      const { ipcRenderer } = require('electron');
      return ipcRenderer.invoke('vault:integration-active-account', { integrationId, accountId });
    }
    return configuredVaultBrokerProvider.requireConfiguredCredentialBroker().setActiveIntegrationAccount(integrationId, accountId);
  }

  private async getLocalMetadataForSettings(
    integrationId: string,
    accountId?: string,
    agentContext?: ToolExecutionContext,
  ): Promise<BrokerIntegrationMetadataResponse | null> {
    try {
      return await this.getLocalMetadata(integrationId, accountId, agentContext);
    } catch {
      // Settings/catalog discovery must remain usable before the local vault is
      // configured or unlocked. Never fall back to legacy secret-bearing rows.
      console.warn(`[IntegrationService] Local vault metadata unavailable for ${ integrationId }`);
      return null;
    }
  }

  // ─── Account management ───────────────────────────────────────────

  /** Invalidate the active-account selection for one integration or all integrations. */
  clearActiveAccountCache(integrationId?: string): void {
    if (integrationId !== undefined) {
      this.activeAccountCache.delete(integrationId);
      this.activeAccountInflight.delete(integrationId);
      return;
    }
    this.activeAccountCache.clear();
    this.activeAccountInflight.clear();
  }

  /** Clear account and provider model catalogs after Cloud applies remote vault records. */
  async invalidateCachesAfterVaultPull(): Promise<void> {
    this.clearActiveAccountCache();
    try {
      const { clearBrokeredModelListCache } = await import('./brokeredModelList');
      clearBrokeredModelListCache();
    } catch (err) {
      console.warn('[IntegrationService] Could not clear brokered model-list cache:', err);
    }
    try {
      const { clearCodexModelCatalogCache } = await import('../languagemodels/codexModelCatalog');
      clearCodexModelCatalogCache();
    } catch (err) {
      console.warn('[IntegrationService] Could not clear Codex model catalog cache:', err);
    }
    try {
      const { clearClaudeModelCatalogCache } = await import('../languagemodels/claudeModelCatalog');
      clearClaudeModelCatalogCache();
    } catch (err) {
      console.warn('[IntegrationService] Could not clear Claude model catalog cache:', err);
    }
    try {
      const { grokModelCatalog } = await import('../languagemodels/GrokModelCatalog');
      grokModelCatalog.clear();
    } catch (err) {
      console.warn('[IntegrationService] Could not clear Grok model catalog cache:', err);
    }
    try {
      const { modelDiscoveryService } = await import('../languagemodels/ModelDiscoveryService');
      modelDiscoveryService.clearCache();
    } catch (err) {
      console.warn('[IntegrationService] Could not clear model discovery cache:', err);
    }
  }

  /** Get the active/default account_id for an integration */
  async getActiveAccountId(integrationId: string, options: MetadataReadOptions = {}): Promise<string> {
    if (usesContainerVaultAuthority()) {
      // Agent-scoped website reads are per caller: never share them through the integration-keyed cache.
      if (options.strict || (options.agentContext && integrationId === 'website')) {
        const metadata = await this.getLocalMetadata(integrationId, undefined, options.agentContext);
        const accountId = this.implicitAccountId(metadata, integrationId);
        if (!accountId) throw new Error(`No local vault account is configured for ${ integrationId }`);
        return accountId;
      }
      const cached = this.activeAccountCache.get(integrationId);
      if (cached && cached.expiresAt > Date.now()) return cached.accountId;
      if (cached) this.activeAccountCache.delete(integrationId);
      let pending = this.activeAccountInflight.get(integrationId);
      if (!pending) {
        pending = (async() => {
          const metadata = await this.getLocalMetadata(integrationId, undefined, options.agentContext);
          const accountId = this.implicitAccountId(metadata, integrationId);
          if (!accountId) throw new Error(`No local vault account is configured for ${ integrationId }`);
          if (this.activeAccountInflight.get(integrationId) === pending) {
            this.activeAccountCache.set(integrationId, { accountId, expiresAt: Date.now() + 60_000 });
          }
          return accountId;
        })();
        this.activeAccountInflight.set(integrationId, pending);
      }
      try { return await pending } finally {
        if (this.activeAccountInflight.get(integrationId) === pending) this.activeAccountInflight.delete(integrationId);
      }
    }
    return IntegrationValueModel.getDefaultAccountId(integrationId);
  }

  /** Set which account is the default for an integration.
   *  Clears is_default on all other accounts, sets it on the target. */
  async setActiveAccount(integrationId: string, accountId: string): Promise<void> {
    this.activeAccountCache.delete(integrationId);
    this.activeAccountInflight.delete(integrationId);
    if (usesContainerVaultAuthority()) {
      await this.setLocalActiveAccount(integrationId, accountId);
      this.activeAccountCache.delete(integrationId);
      console.log(`[IntegrationService] Local vault active account for ${ integrationId } set to: ${ accountId }`);
      return;
    }
    await IntegrationValueModel.setDefaultAccount(integrationId, accountId);
    this.activeAccountCache.delete(integrationId);
    console.log(`[IntegrationService] Default account for ${ integrationId } set to: ${ accountId }`);
  }

  /** Set a human-readable label for an account */
  async setAccountLabel(integrationId: string, accountId: string, label: string): Promise<void> {
    await this.setIntegrationValue({
      integration_id: integrationId,
      account_id:     accountId,
      property:       'account_label',
      value:          label,
    });
  }

  /** Name the account an OAuth sign-in will connect. In vault mode the vault
   *  creates the empty account itself, since Desktop cannot write vault values. */
  async prepareOAuthAccount(integrationId: string, accountId: string, label: string): Promise<void> {
    if (!usesContainerVaultAuthority()) {
      await this.setAccountLabel(integrationId, accountId, label);
      return;
    }
    this.validateLocalMetadataIds(integrationId, accountId);
    if (this.isRendererProcess()) {
      const { ipcRenderer } = require('electron');
      await ipcRenderer.invoke('vault:integration-oauth-account', { integrationId, accountId, label });
      return;
    }
    const client = configuredVaultBrokerProvider.getConfiguredApprovalClient();
    if (!client) throw new Error('Desktop vault service is unavailable');
    await client.ensureOAuthAccount(integrationId, accountId, label);
  }

  /** Get the label for an account */
  async getAccountLabel(integrationId: string, accountId: string): Promise<string> {
    if (usesContainerVaultAuthority()) {
      const metadata = await this.getLocalMetadataForSettings(integrationId, accountId);
      return metadata?.accounts.find(account => account.accountId === accountId)?.label || accountId;
    }
    const model = await IntegrationValueModel.findByKey(integrationId, accountId, 'account_label');
    return model?.attributes.value || accountId;
  }

  /**
   * List accounts. The item's Vault AI-access level controls agent visibility;
   * strict only controls whether unavailable or invalid metadata is surfaced.
   */
  async getAccounts(integrationId: string, options: AccountListOptions = {}): Promise<IntegrationAccount[]> {
    const strict = options.strict === true;
    if (usesContainerVaultAuthority()) {
      const metadata = strict
        ? await this.getLocalMetadata(integrationId, undefined, options.agentContext)
        : await this.getLocalMetadataForSettings(integrationId, undefined, options.agentContext);
      if (!metadata) {
        if (strict) throw new Error('Local vault metadata response is unavailable');
        return [];
      }
      if (!Array.isArray(metadata.accounts)) {
        if (strict) throw new Error('Local vault metadata response is invalid');
        return [];
      }
      return metadata.accounts.map(account => ({
        integration_id: integrationId,
        account_id:     account.accountId,
        label:          account.label,
        active:         account.active,
        connected:      account.connected,
        // Older authorities may omit the routing bit; callers treat an absent
        // value as credentialed and therefore fail closed through the broker.
        credentialRequired: (account as typeof account & { credentialRequired?: boolean }).credentialRequired,
        ...(account.humanItem === true ? { humanItem: true } : {}),
        connected_at:   account.properties.connected_at ? new Date(account.properties.connected_at) : undefined,
      }));
    }
    const accountIds = await IntegrationValueModel.getDistinctAccounts(integrationId);
    const accounts: IntegrationAccount[] = [];

    for (const accountId of accountIds) {
      const label = await this.getAccountLabel(integrationId, accountId);
      const status = await this.getConnectionStatus(integrationId, accountId);

      // Check is_default from any row for this account
      const accountRows = usesContainerVaultAuthority()
        ? await IntegrationValueModel.findMetadataByAccount(integrationId, accountId)
        : await IntegrationValueModel.findByAccount(integrationId, accountId);
      const isDefault = accountRows.some(m => !!m.attributes.is_default);

      accounts.push({
        integration_id: integrationId,
        account_id:     accountId,
        label,
        active:         isDefault,
        connected:      status.connected,
        connected_at:   status.connected_at,
      });
    }

    return accounts;
  }

  /** Delete an entire account and all its values */
  async deleteAccount(integrationId: string, accountId: string): Promise<boolean> {
    if (usesContainerVaultAuthority()) {
      throw new Error('unsupported_secret_egress: manage local vault accounts in the isolated vault UI');
    }
    const models = await IntegrationValueModel.findByAccount(integrationId, accountId);
    if (models.length === 0) return false;

    const wasDefault = models.some(m => !!m.attributes.is_default);

    for (const model of models) {
      const value = this.modelToValue(model);
      await model.delete();
      this.notifyValueChange(value, 'deleted');
    }

    console.log(`[IntegrationService] Deleted account ${ accountId } for ${ integrationId }`);

    // If the deleted account was the default, assign default to the first remaining account
    if (wasDefault) {
      const remainingAccounts = await IntegrationValueModel.getDistinctAccounts(integrationId);
      if (remainingAccounts.length > 0) {
        await IntegrationValueModel.setDefaultAccount(integrationId, remainingAccounts[0]);
        console.log(`[IntegrationService] Reassigned default to ${ remainingAccounts[0] } for ${ integrationId }`);
      }
    }

    return true;
  }

  // ─── Value CRUD (account-aware) ───────────────────────────────────

  async setIntegrationValue(input: IntegrationValueInput): Promise<IntegrationValue> {
    const integrationId = typeof input.integration_id === 'string' ? input.integration_id.trim() : '';
    const property = typeof input.property === 'string' ? input.property.trim() : '';
    const value = typeof input.value === 'string' ? input.value : String(input.value ?? '');
    if (!integrationId || !property) {
      throw new Error('Integration values require an integration_id and property.');
    }
    if (usesContainerVaultAuthority()) {
      throw new Error('unsupported_secret_egress: edit local vault integration values in the isolated vault UI');
    }

    const accountId = typeof input.account_id === 'string' && input.account_id.trim()
      ? input.account_id.trim()
      : DEFAULT_ACCOUNT_ID;

    // If this is the first account for this integration, auto-mark as default
    const existingAccounts = await IntegrationValueModel.getDistinctAccounts(integrationId);
    const isFirstAccount = existingAccounts.length === 0 || (existingAccounts.length === 1 && existingAccounts[0] === accountId);

    const { model, wasUpdate } = await IntegrationValueModel.upsert(
      integrationId,
      accountId,
      property,
      value,
    );

    // Auto-set default on first account
    if (isFirstAccount && !model.attributes.is_default) {
      await IntegrationValueModel.setDefaultAccount(integrationId, accountId);
    }

    const action = wasUpdate ? 'updated' : 'created';
    console.log(`[IntegrationService] ${ wasUpdate ? 'Updated' : 'Created' } value: ${ integrationId }/${ accountId }.${ property }`);

    const savedValue = this.modelToValue(model);
    this.notifyValueChange(savedValue, action);
    return savedValue;
  }

  async setMultipleValues(inputs: IntegrationValueInput[]): Promise<IntegrationValue[]> {
    const values: IntegrationValue[] = [];

    for (const input of inputs) {
      const value = await this.setIntegrationValue(input);
      values.push(value);
    }

    return values;
  }

  // ─── Connection status (account-aware) ────────────────────────────

  async setConnectionStatus(integrationId: string, connected: boolean, accountId?: string): Promise<void> {
    const acctId = accountId || DEFAULT_ACCOUNT_ID;

    await this.setIntegrationValue({
      integration_id: integrationId,
      account_id:     acctId,
      property:       'connection_status',
      value:          connected.toString(),
    });

    if (connected) {
      await this.setIntegrationValue({
        integration_id: integrationId,
        account_id:     acctId,
        property:       'connected_at',
        value:          new Date().toISOString(),
      });
    }

    await this.setIntegrationValue({
      integration_id: integrationId,
      account_id:     acctId,
      property:       'last_sync_at',
      value:          new Date().toISOString(),
    });

    if (connected) {
      try {
        const [{ clearBrokeredModelListCache }, { clearCodexModelCatalogCache }, { clearClaudeModelCatalogCache }] = await Promise.all([
          import('./brokeredModelList'),
          import('../languagemodels/codexModelCatalog'),
          import('../languagemodels/claudeModelCatalog'),
        ]);
        clearBrokeredModelListCache();
        clearCodexModelCatalogCache();
        clearClaudeModelCatalogCache();
      } catch (err) {
        console.warn('[IntegrationService] Could not clear model-list caches:', err);
      }
    }

    const { integrations } = await import('../integrations/catalog');
    const integration = integrations[integrationId];
    if (integration?.category === 'AI Infrastructure') {
      try {
        const { getModelProviderService } = await import('./ModelProviderService');
        await getModelProviderService().notifyProviderConnectionChanged(integrationId);
      } catch (err) {
        console.warn('[IntegrationService] Could not clear provider status memory:', err);
      }
      try {
        const { getModelProviderService } = await import('./ModelProviderService');
        await getModelProviderService().reconcilePrimaryProvider(false, connected ? integrationId : '');
      } catch (err) {
        console.warn('[IntegrationService] Could not reconcile model provider:', err);
      }
    }
  }

  async getConnectionStatus(integrationId: string, accountId?: string, options: MetadataReadOptions = {}): Promise<IntegrationConnectionStatus> {
    if (usesContainerVaultAuthority()) {
      const metadata = await this.getLocalMetadataForSettings(integrationId, accountId, options.agentContext);
      const acctId = accountId || (metadata ? this.implicitAccountId(metadata, integrationId) : undefined) || DEFAULT_ACCOUNT_ID;
      const account = metadata?.accounts.find(candidate => candidate.accountId === acctId);
      return {
        integration_id: integrationId,
        account_id:     acctId,
        connected:      account?.connected === true,
        connected_at:   account?.properties.connected_at ? new Date(account.properties.connected_at) : undefined,
        last_sync_at:   account?.properties.last_sync_at ? new Date(account.properties.last_sync_at) : undefined,
      };
    }

    const acctId = accountId || DEFAULT_ACCOUNT_ID;

    const statusModel = await IntegrationValueModel.findByKey(integrationId, acctId, 'connection_status');
    const connectedAtModel = await IntegrationValueModel.findByKey(integrationId, acctId, 'connected_at');
    const lastSyncModel = await IntegrationValueModel.findByKey(integrationId, acctId, 'last_sync_at');

    return {
      integration_id: integrationId,
      account_id:     acctId,
      connected:      statusModel?.attributes.value === 'true',
      connected_at:   connectedAtModel ? new Date(connectedAtModel.attributes.value!) : undefined,
      last_sync_at:   lastSyncModel ? new Date(lastSyncModel.attributes.value!) : undefined,
    };
  }

  /** Check if ANY account for this integration is connected */
  async isAnyAccountConnected(integrationId: string, options: MetadataReadOptions = {}): Promise<boolean> {
    if (usesContainerVaultAuthority()) {
      // Execution must distinguish an unavailable vault from a disconnected account.
      // getAccounts() is a settings helper that deliberately swallows metadata errors.
      const metadata = await this.getLocalMetadata(integrationId, undefined, options.agentContext);
      return metadata.accounts.some(account => account.connected);
    }
    return IntegrationValueModel.existsWithPropertyValue(integrationId, 'connection_status', 'true');
  }

  /** Get all enabled integrations — any integration_id that has at least one account with stored values */
  async getEnabledIntegrations(): Promise<{ integrationId: string; accounts: IntegrationAccount[] }[]> {
    let allIds: string[];
    if (usesContainerVaultAuthority()) {
      // Metadata is queried from the authority, but integration ids are public
      // catalog data. Legacy ids remain only as migration-era discovery hints;
      // their values and connection state are never read here.
      const [{ integrations }, { getIntegrationConfigLoader }] = await Promise.all([
        import('../integrations/catalog'),
        import('../integrations/configApi'),
      ]);
      const loader = getIntegrationConfigLoader();
      await loader.loadAll();
      const hints = await IntegrationValueModel.getDistinctIntegrations().catch(() => []);
      allIds = [...new Set([
        ...Object.keys(integrations),
        ...loader.getAvailableIntegrations(),
        ...hints,
      ])];
    } else {
      allIds = await IntegrationValueModel.getDistinctIntegrations();
    }
    const results: { integrationId: string; accounts: IntegrationAccount[] }[] = [];

    for (const integrationId of allIds) {
      const accounts = await this.getAccounts(integrationId);
      if (accounts.length > 0) {
        results.push({ integrationId, accounts });
      }
    }

    return results;
  }

  // ─── Form values (account-aware) ─────────────────────────────────

  /** Get form values for the active account (or a specific account) */
  async getFormValues(integrationId: string, accountId?: string, options: MetadataReadOptions = {}): Promise<IntegrationValue[]> {
    if (usesContainerVaultAuthority()) {
      // Compatibility callers may still ask for "form" values while building
      // provider clients. Return only routing-safe metadata; credential fields
      // are injected at the final outbound broker hop.
      return this.getMetadataValues(integrationId, accountId, options);
    }
    const acctId = accountId || await this.getActiveAccountId(integrationId);

    const models = await IntegrationValueModel.getFormValues(integrationId, acctId, SYSTEM_PROPERTIES);

    console.log(`[IntegrationService] Fetched ${ models.length } form values for ${ integrationId }/${ acctId }`);
    return models.map(m => this.modelToValue(m));
  }

  /**
   * Read the non-secret configuration needed to select and route an integration.
   * Default stays usable when the vault is down. `strict` propagates that fault.
   */
  async getMetadataValues(integrationId: string, accountId?: string, options: MetadataReadOptions = {}): Promise<IntegrationValue[]> {
    if (usesContainerVaultAuthority()) {
      const metadata = options.strict
        ? await this.getLocalMetadata(integrationId, accountId, options.agentContext)
        : await this.getLocalMetadataForSettings(integrationId, accountId, options.agentContext);
      if (!metadata) {
        if (options.strict) throw new Error('Local vault metadata response is unavailable');
        return [];
      }
      if (!Array.isArray(metadata.accounts)) {
        if (options.strict) throw new Error('Local vault metadata response is invalid');
        return [];
      }
      const acctId = accountId || this.implicitAccountId(metadata, integrationId);
      if (typeof acctId !== 'string' || !acctId) {
        if (options.strict) throw new Error('Local vault metadata account is unavailable');
        return [];
      }
      const account = metadata.accounts.find(candidate => candidate.accountId === acctId);
      if (!account) {
        if (options.strict) throw new Error('Local vault metadata account is unavailable');
        return [];
      }
      const properties = account.properties as unknown;
      if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
        if (options.strict) throw new Error('Local vault metadata properties are invalid');
        return [];
      }
      const entries = Object.entries(properties as Record<string, unknown>);
      if (options.strict && entries.some(([, value]) => typeof value !== 'string')) {
        throw new Error('Local vault metadata properties are invalid');
      }
      const updatedAt = new Date(0);
      return entries
        .filter(([property]) => {
          if (property === 'website_urls' || property === 'agent_policy') {
            return integrationId === 'website' && account.humanItem === true;
          }
          if (property === 'website_url' || property === 'agents') return integrationId === 'website';
          return true;
        })
        .map(([property, value], index) => ({
          value_id:       -(index + 1),
          integration_id: integrationId,
          account_id:     account.accountId,
          property,
          value:          value as string,
          is_default:     account.active,
          created_at:     updatedAt,
          updated_at:     updatedAt,
        }));
    }
    const acctId = accountId || await this.getActiveAccountId(integrationId);
    const models = await IntegrationValueModel.findMetadataByAccount(integrationId, acctId);
    return models.map(model => this.modelToValue(model));
  }

  async getSerializableFormValues(integrationId: string, accountId: string): Promise<VaultCredentialReadResult> {
    if (usesContainerVaultAuthority()) {
      return {
        success: false,
        error:   {
          code:    'VAULT_DECRYPT_FAILED',
          message: 'unsupported_secret_egress: form credentials are only available inside the local vault UI',
        },
      };
    }
    try {
      const models = await IntegrationValueModel.getFormValues(integrationId, accountId, SYSTEM_PROPERTIES);
      return normalizeVaultCredentialValues(models.map(m => this.modelToValue(m)));
    } catch (error) {
      return {
        success: false,
        error:   {
          code:    'VAULT_DECRYPT_FAILED',
          message: error instanceof Error ? error.message : 'Unable to read vault credential.',
        },
      };
    }
  }

  async setFormValues(inputs: IntegrationValueInput[]): Promise<IntegrationValue[]> {
    const filteredInputs = inputs.filter(input => !SYSTEM_PROPERTIES.includes(input.property));
    return this.setMultipleValues(filteredInputs);
  }

  // ─── Raw value access (account-aware) ─────────────────────────────

  /** Get a value from the active account (backward-compat) */
  async getIntegrationValue(
    integrationId: string,
    property: string,
    accountId?: string,
    options: MetadataReadOptions = {},
  ): Promise<IntegrationValue | null> {
    if (usesContainerVaultAuthority()) {
      const isHumanWebsiteMetadata = integrationId === 'website' &&
        (property === 'website_urls' || property === 'agent_policy');
      const isWebsiteLoginMetadata = integrationId === 'website' &&
        (property === 'website_url' || property === 'agents');
      if (!LOCAL_METADATA_PROPERTIES.has(property) && !isWebsiteLoginMetadata && !isHumanWebsiteMetadata) {
        throw new Error('unsupported_secret_egress: use an authenticated outbound vault broker operation');
      }
      const metadata = await this.getMetadataValues(integrationId, accountId, options);
      return metadata.find(value => value.property === property) ?? null;
    }
    const acctId = accountId || await this.getActiveAccountId(integrationId);
    // Agent/tool execution runs in main and reads the new encrypted vault first.
    // Renderer forms and a missing migrated item keep the legacy store as a
    // read-only fallback during the verified migration window.
    if (typeof process !== 'undefined' && process.type !== 'renderer') {
      const { getDesktopVaultClient } = await import('./DesktopVaultClient');
      const vault = getDesktopVaultClient();
      if (vault.isUnlocked()) {
        const value = await vault.resolveCredential({
          integrationId, accountId: acctId, property, agentId: 'sulla', level: 'autofill',
        });
        if (value !== null) {
          return {
            value_id:       -1,
            integration_id: integrationId,
            account_id:     acctId,
            property,
            value,
            is_default:     false,
            created_at:     new Date(0),
            updated_at:     new Date(0),
          };
        }
      }
    }
    const model = await IntegrationValueModel.findByKey(integrationId, acctId, property);
    return model ? this.modelToValue(model) : null;
  }

  /** Get all values for the active account (backward-compat) */
  async getIntegrationValues(integrationId: string, accountId?: string): Promise<IntegrationValue[]> {
    if (usesContainerVaultAuthority()) {
      return this.getMetadataValues(integrationId, accountId);
    }
    const acctId = accountId || await this.getActiveAccountId(integrationId);
    const models = await IntegrationValueModel.findByAccount(integrationId, acctId);
    return models.map(m => this.modelToValue(m));
  }

  async getAllIntegrationValues(): Promise<IntegrationValue[]> {
    if (usesContainerVaultAuthority()) {
      throw new Error('unsupported_secret_egress: bulk integration values are unavailable outside the vault');
    }
    const models = await IntegrationValueModel.all();
    console.log(`[IntegrationService] Fetched ${ models.length } total values`);
    return models.map(m => this.modelToValue(m));
  }

  // ─── Delete (account-aware) ───────────────────────────────────────

  async deleteIntegrationValue(integrationId: string, property: string, accountId?: string): Promise<boolean> {
    if (usesContainerVaultAuthority()) {
      throw new Error('unsupported_secret_egress: manage local vault integration values in the isolated vault UI');
    }
    const acctId = accountId || await this.getActiveAccountId(integrationId);

    const model = await IntegrationValueModel.findByKey(integrationId, acctId, property);
    if (!model) return false;

    const value = this.modelToValue(model);
    await model.delete();
    console.log(`[IntegrationService] Deleted value: ${ integrationId }/${ acctId }.${ property }`);
    this.notifyValueChange(value, 'deleted');
    return true;
  }

  // ─── Select box options ──────────────────────────────────────────

  /**
   * Resolve select box options for a property.
   * Passes current form values to the provider so it can use credentials to call APIs.
   */
  async getSelectOptions(
    selectBoxId: string,
    integrationId: string,
    accountId: string,
    formValues: Record<string, string>,
  ): Promise<SelectOption[]> {
    const provider = getSelectBoxProvider(selectBoxId);

    if (!provider) {
      console.warn(`[IntegrationService] No SelectBoxProvider found for id: ${ selectBoxId }`);

      return [];
    }

    return provider.getOptions({ integrationId, accountId, formValues });
  }

  // ─── OAuth convenience methods ──────────────────────────────────

  /**
   * Start an OAuth 2.0 authorization flow for an integration.
   * Lazy-loads OAuthService to avoid circular deps.
   */
  async startOAuthFlow(
    integrationId: string,
    providerId: string,
    clientId: string,
    clientSecret: string,
    accountId?: string,
    extraScopes?: string[],
    persist = true,
    accountLabel?: string,
  ): Promise<import('../integrations/oauth/OAuthProvider').OAuthTokenSet> {
    const { getOAuthService } = await import('./OAuthService');
    const oauthService = getOAuthService();
    return oauthService.startFlow(
      integrationId, providerId, clientId, clientSecret,
      accountId || DEFAULT_ACCOUNT_ID, extraScopes || [], persist, accountLabel,
    );
  }

  /**
   * Get a valid access token for an OAuth integration, auto-refreshing if needed.
   */
  async getOAuthAccessToken(integrationId: string, accountId?: string): Promise<string> {
    const { getOAuthService } = await import('./OAuthService');
    const oauthService = getOAuthService();
    return oauthService.getAccessToken(integrationId, accountId || DEFAULT_ACCOUNT_ID);
  }

  /**
   * Revoke and delete OAuth tokens, disconnecting the account.
   */
  async revokeOAuthTokens(integrationId: string, accountId?: string): Promise<void> {
    const { getOAuthService } = await import('./OAuthService');
    const oauthService = getOAuthService();
    return oauthService.revokeTokens(integrationId, accountId || DEFAULT_ACCOUNT_ID);
  }

  async deleteIntegrationValues(integrationId: string, accountId?: string): Promise<boolean> {
    if (usesContainerVaultAuthority()) {
      throw new Error('unsupported_secret_egress: manage local vault integration accounts in the isolated vault UI');
    }
    if (accountId) {
      return this.deleteAccount(integrationId, accountId);
    }

    const models = await IntegrationValueModel.findByIntegration(integrationId);
    if (models.length === 0) return false;

    for (const model of models) {
      const value = this.modelToValue(model);
      await model.delete();
      this.notifyValueChange(value, 'deleted');
    }

    console.log(`[IntegrationService] Deleted ${ models.length } values for ${ integrationId }`);
    return true;
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * ModelProviderService — Single source of truth for LLM provider / model selection.
 *
 * Lives in the main process only. Owns:
 * - Active provider + model state (in-memory after init, persisted to DB)
 * - All DB reads/writes for provider/model config (SullaSettingsModel + IntegrationService)
 * - IPC handlers for renderer queries and mutations
 * - Broadcasting state changes to all BrowserWindows
 * - Notifying in-process listeners (LLMRegistry) on change
 *
 * Renderers are thin IPC clients — they never read/write provider settings directly.
 */

import { getIntegrationService } from './IntegrationService';
import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import { integrations } from '../integrations/catalog';
import { getSelectBoxProvider } from '../integrations/select_box';
import { clearProviderCliStatus, getCliStatus } from '../tools/models/shared';

import { getPendingCredential, hasPendingCredential } from '@pkg/main/firstRun/pendingCredentials';
import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';
import { getServiceLifecycleManager } from './ServiceLifecycleManager';
import { resolveProviderAccess, type ProviderAccessMethod } from '@pkg/shared/providerAccess';

// IDs curated in Sulla Cloud's public shared catalog. Unknown/custom/local
// providers must never trigger a catalog download simply to list their models.
const PRIVATE_CATALOG_PROVIDER_IDS = new Set(['custom', 'ollama', 'antigravity']);

// ── Public types ─────────────────────────────────────────────────

export interface ModelProviderState {
  primaryProvider:     string;
  secondaryProvider:   string;
  heartbeatProvider:   string;
  /**
   * Provider used by subconscious agents (memory recall/writer,
   * summarizer). Defaults to 'default', which means "fall back to the
   * secondary provider". Any provider including 'claude-code' is valid here —
   * setting it to 'claude-code' runs a full autonomous Claude Code subprocess
   * for each subconscious turn.
   */
  subconsciousProvider: string;
  activeModelId:       string;
  modelMode:           'remote';
  /** Model ID override for secondary/fallback LLM. '' = use provider's integration config. */
  secondaryModelId:    string;
  /** Model ID override for heartbeat agent. '' = use provider's integration config. */
  heartbeatModelId:    string;
  /** Model ID override for subconscious agents and spawned sub-agents. '' = use provider's integration config. */
  subconsciousModelId: string;
}

export interface ProviderInfo {
  id:        string;
  name:      string;
  connected: boolean;
  connectionStatus?: 'unknown';
  /** Set when the latest check was inconclusive and this is the last confirmed connected state. */
  connectionStale?: true;
  accessMethod?: ProviderAccessMethod;
  accessLabel?:  string;
  selectable?:   boolean;
}

export type ModelSelectionMode = import('@pkg/shared/providerAccess').ModelSelectionMode;

export interface ProviderModelInfo {
  source?:        'shared-model-catalog' | 'private-endpoint';
  provenance?:    Record<string, unknown>;
  sourceReceipt?: Record<string, unknown>;
  maxContextWindow?: number;
  maxOutputTokens?: number;
  catalog?:       { authority: 'shared-model-catalog'; state: 'fresh' | 'stale' | 'unavailable'; fetchedAt?: number };
  aliases?:       string[];
  capabilities?:  import('../languagemodels/sharedModelCatalog').SharedCatalogModel['capabilities'];
  catalogRevision?: string;
  minimumClientVersion?: string;
  contextWindow?: number;
  id:             string;
  name:           string;
  description?:   string;
  /** Effort levels the model accepts, as its CLI reports them. */
  efforts?:       { id: string; description?: string }[];
  defaultEffort?: string;
  /** The model the provider recommends moving to, when it names one. */
  upgrade?:       string;
  /** True when the entry comes from a fixed list, not from the provider. */
  unverified?:    boolean;
  /** Automatic provider/CLI selection versus an exact provider model id. */
  selectionMode?: ModelSelectionMode;
}

// ── Excluded from the model selector dropdown ────────────────────
const EXCLUDED_PROVIDER_IDS = ['activepieces', 'composio', 'mcp', 'enterprise_gateway'];

// ── Service ──────────────────────────────────────────────────────

type ChangeListener = (state: ModelProviderState) => void;

class ModelProviderService {
  private state: ModelProviderState = {
    primaryProvider:      '',
    secondaryProvider:    '',
    heartbeatProvider:    'default',
    subconsciousProvider: 'claude-code',
    activeModelId:        '',
    modelMode:            'remote',
    secondaryModelId:     '',
    heartbeatModelId:     'fast',
    subconsciousModelId:  'fast',
  };

  private initialized = false;
  private ipcRegistered = false;
  private changeListeners: ChangeListener[] = [];
  private vaultListenerRegistered = false;
  /** Last definite connected result per provider. An inconclusive check (timeout, busy VM, locked vault) never hides a provider that was signed in. */
  private readonly lastConnectedProviders = new Map<string, ProviderInfo>();

  // ── Lifecycle ──────────────────────────────────────────────────

  /**
   * Register IPC handlers. Safe to call before the database is ready —
   * handlers respond from in-memory defaults and catch DB errors internally.
   * Idempotent; safe to call multiple times.
   */
  registerIpc(): void {
    if (this.ipcRegistered) return;
    this.registerIpcHandlers();
    this.ipcRegistered = true;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;

    // Ensure IPC handlers are registered. This is idempotent — if they were
    // already registered early (before DB was ready), this is a no-op.
    this.registerIpc();

    // Load persisted state. If this throws, the service still responds to
    // IPC with sensible defaults from the initial state object.
    try {
      await this.loadStateFromDB();
      await this.reconcilePrimaryProvider();
    } catch (err) {
      console.warn('[ModelProviderService] loadStateFromDB failed — using defaults:', err);
      // Defaults remain available to settings IPC, but execution must wait for
      // a successful lifecycle retry to load the user's actual configuration.
      throw err;
    }

    this.initialized = true;
    if (!this.vaultListenerRegistered) {
      this.vaultListenerRegistered = true;
      getServiceLifecycleManager().on('vault:state', (unlocked: boolean) => {
        if (unlocked) void this.reconcilePrimaryProvider();
        else this.forgetLastKnownConnections();
      });
    }
    console.log('[ModelProviderService] Initialized:', JSON.stringify(this.state));

    // Broadcast to any windows that opened before the service was ready,
    // so they pick up the correct DB-backed state instead of stale fallback data.
    await this.broadcastChange();
  }

  // ── Getters (synchronous — read from in-memory state) ──────────

  getState(): ModelProviderState {
    return { ...this.state };
  }

  /** True once the saved model choice has been loaded. */
  isInitialized(): boolean {
    return this.initialized;
  }

  getPrimaryProvider(): string {
    return this.state.primaryProvider;
  }

  getActiveModelId(): string {
    return this.state.activeModelId;
  }

  getModelMode(): 'remote' {
    return 'remote';
  }

  getSecondaryProvider(): string {
    return this.state.secondaryProvider;
  }

  getSecondaryModelId(): string {
    return this.state.secondaryModelId;
  }

  getHeartbeatProvider(): string {
    return this.state.heartbeatProvider;
  }

  getSubconsciousProvider(): string {
    return this.state.subconsciousProvider;
  }

  getHeartbeatModelId(): string {
    return this.state.heartbeatModelId;
  }

  getSubconsciousModelId(): string {
    return this.state.subconsciousModelId;
  }

  // ── Queries (async — may hit IntegrationService / DB) ──────────

  /**
   * The account the runtime will actually use. `unknown` is reserved for a
   * real metadata fault (locked/unavailable vault, failed active-account
   * read); a missing or disconnected selected account is a known, unrunnable
   * state and never borrows another account.
   */
  private async selectedAccount(providerId: string): Promise<{ account?: { accountId: string; connected: boolean }; unknown: boolean }> {
    const integrationService = getIntegrationService();
    try {
      const accounts = await integrationService.getAccounts(providerId, { strict: true });
      if (!accounts.length) return { unknown: false };
      let activeAccountId = '';
      try {
        activeAccountId = await integrationService.getActiveAccountId(providerId);
      } catch {
        return { unknown: true };
      }
      // GrokService.create runs on a connected 'oauth' account whenever one
      // exists, even if an API account is selected. Label that actual lane.
      const grokOAuth = providerId === 'grok' ? accounts.find(candidate => candidate.account_id === 'oauth' && candidate.connected) : undefined;
      const account = grokOAuth
        ?? accounts.find(candidate => candidate.account_id === activeAccountId)
        ?? (activeAccountId ? undefined : accounts.find(candidate => candidate.active));
      return account
        ? { account: { accountId: account.account_id, connected: account.connected }, unknown: false }
        : { account: { accountId: activeAccountId, connected: false }, unknown: false };
    } catch {
      // A missing or locked vault is unknown, not permission to choose another
      // account whose billing lane may differ from the selected one.
      return { unknown: true };
    }
  }

  /**
   * A definite result (connected, or definitely signed out / not set up) replaces the remembered one.
   * An inconclusive result keeps the provider's last confirmed connected state, so a slow probe
   * never makes a signed-in provider disappear from pickers. Applies to every provider alike.
   */
  private withLastKnownConnection(info: ProviderInfo): ProviderInfo {
    if (info.connectionStatus !== 'unknown') {
      if (info.connected) this.lastConnectedProviders.set(info.id, info);
      else this.lastConnectedProviders.delete(info.id);

      return info;
    }
    const known = this.lastConnectedProviders.get(info.id);
    if (!known) return info;
    console.warn(`[ModelProviderService] ${ info.id } connection check was inconclusive; keeping its last confirmed connected state`);

    return { ...known, connectionStale: true };
  }

  /**
   * Drop remembered connection states. Called whenever the connection or the
   * selected account may have changed (sign-in/out, account switch, vault
   * lock) so an inconclusive check never revives a state that is no longer true.
   */
  private forgetLastKnownConnections(providerId?: string): void {
    if (providerId) this.lastConnectedProviders.delete(providerId);
    else this.lastConnectedProviders.clear();
  }

  private modelInfo(providerId: string, model: { id: string; name: string; description?: string; efforts?: { id: string; description?: string }[]; defaultEffort?: string; upgrade?: string; unverified?: boolean }): ProviderModelInfo {
    const automatic = model.id === providerId && /^auto\b/i.test(model.name.trim());
    // parseClaudeCliModels marks a CLI family alias (its id differs from the
    // CLI's resolvedModel) with this suffix; the CLI picks the version.
    const alias = providerId === 'claude-code' && / \(CLI alias\)$/.test(model.name);
    return { ...model, selectionMode: automatic ? 'automatic' : alias ? 'alias' : 'exact' };
  }

  async getAvailableProviders(): Promise<ProviderInfo[]> {
    const providers: ProviderInfo[] = [];

    const allIntegrations = Object.values(integrations);
    console.log(`[ModelProviderService] getAvailableProviders: ${ allIntegrations.length } total integrations loaded`);

    const candidates = allIntegrations.filter(i => i.category === 'AI Infrastructure' && !EXCLUDED_PROVIDER_IDS.includes(i.id));
    // Vault-metadata lookups run in parallel so opening the window is fast.
    const results = await Promise.allSettled(candidates.map(async(integration) => {
      const antigravity = integration.id === 'antigravity';
      const selected = antigravity ? { account: undefined, unknown: false } : await this.selectedAccount(integration.id);
      // Custom discovery has no provider-owned default endpoint. A saved key
      // without a base URL cannot be called, so do not advertise it as connected.
      if (integration.id === 'custom' && selected.account?.connected) {
        try {
          const values = await getIntegrationService().getFormValues('custom', selected.account.accountId);
          const endpointConfigured = values.some(value => value.property === 'base_url' && typeof value.value === 'string' && value.value.trim().length > 0);
          if (!endpointConfigured) {
            return { id: integration.id, name: integration.name, connected: false, accessMethod: 'unknown', accessLabel: 'No endpoint configured', selectable: false } as ProviderInfo;
          }
        } catch {
          // A failed read is inconclusive, not a sign-out.
          return { id: integration.id, name: integration.name, connected: false, accessMethod: 'unknown', accessLabel: 'Connection unavailable', selectable: false, connectionStatus: 'unknown' } as ProviderInfo;
        }
      }
      let cliInstalled = false;
      let cliStatusUnknown = false;
      // OpenCode and Cursor own credentials in their CLIs. A runnable CLI is
      // enough to show the provider; spawn-time errors give the exact login step.
      if (!selected.unknown && !selected.account && (integration.id === 'opencode' || integration.id === 'cursor' || antigravity)) {
        try {
          const status = await getCliStatus(integration.id);
          if (status.unavailable) {
            cliStatusUnknown = true;
          } else {
            cliInstalled = antigravity ? status.authenticated === true : status.installed;
          }
        } catch (err) {
          cliStatusUnknown = true;
          console.warn(`[ModelProviderService] CLI status check failed for ${ integration.id }: ${ err instanceof Error ? err.message : String(err) }`);
        }
      }

      const access = resolveProviderAccess(integration.id, {
        account: selected.account,
        cliInstalled,
        integrationAuthType: integration.authType,
        supportsOAuth: integration.oauth === true,
        hasApiKeyProperty: integration.properties?.some(property => property.key === 'api_key') === true,
      });
      const pendingUnknown = !selected.account && !cliInstalled && hasPendingCredential(integration.id);
      // Only a real lookup fault, a transient CLI probe timeout, a not-yet-stored first-run credential,
      // or a connected account whose lane cannot be classified is "unknown". A missing or disconnected
      // selected account is known and not runnable.
      const connectionStatus: 'unknown' | undefined = selected.unknown || cliStatusUnknown || pendingUnknown || (selected.account?.connected === true && access.method === 'unknown') ? 'unknown' : undefined;
      const connected = access.selectable && !connectionStatus;
      return {
        id: integration.id,
        name: integration.name,
        connected,
        accessMethod: access.method,
        accessLabel: access.label,
        selectable: connected,
        ...(connectionStatus ? { connectionStatus } : {}),
      } as ProviderInfo;
    }));
    results.forEach((r, i) => {
      providers.push(this.withLastKnownConnection(r.status === 'fulfilled'
        ? r.value
        : { id: candidates[i].id, name: candidates[i].name, connected: false, accessMethod: 'unknown', accessLabel: 'Connection unavailable', selectable: false, connectionStatus: 'unknown' }));
    });

    console.log(`[ModelProviderService] getAvailableProviders: returning ${ providers.length } providers`);

    return providers;
  }

  private lastLoggedCatalog = new Map<string, string>();

  private logDiscoveredCatalog(providerId: string, source: string, models: ProviderModelInfo[], forceRefresh = false): void {
    const summary = models.map(m => m.efforts?.length
      ? `${ m.id }[${ m.efforts.map(e => e.id).join(',') }]`
      : m.id).join(', ');
    const line = `[ModelCatalog] provider=${ providerId } source=${ source } count=${ models.length } models=${ summary || '(none)' }`;
    if (!forceRefresh && this.lastLoggedCatalog.get(providerId) === line) return;
    this.lastLoggedCatalog.set(providerId, line);
    console.log(line);
  }

  private async isGrokOAuthSubscriptionLane(): Promise<boolean> {
    try {
      if (getPendingCredential('grok')?.values.access_token) return true;
    } catch { /* Pending credentials exist only in the main process. */ }
    const selected = await this.selectedAccount('grok');
    return selected.account?.accountId === 'oauth' && selected.account.connected === true;
  }

  async getModelsForProvider(providerId: string, queryOptions: { liveOnly?: boolean; forceRefresh?: boolean } = {}): Promise<ProviderModelInfo[]> {
    // Public metadata authority is independent of credentials/transport readiness.
    // liveOnly cannot bypass Cloud. Custom/local catalogs remain private.
    const integration = integrations[providerId];
    if (!PRIVATE_CATALOG_PROVIDER_IDS.has(providerId)) {
      if (integration?.properties?.some(property => property.key === 'base_url')) {
        try {
          const values = await getIntegrationService().getFormValues(providerId);
          if (values.some(value => value.property === 'base_url' && value.value?.trim())) {
            this.logDiscoveredCatalog(providerId, 'custom-base-url', []);
            return [];
          }
        } catch {
          this.logDiscoveredCatalog(providerId, 'custom-base-url-unavailable', []);
          return [];
        } // Unknown endpoint constraints are not a public default.
      }
      // Grok OAuth subscription lane serves models + reasoning efforts from the
      // private CLI subscription proxy (cli-chat-proxy.grok.com), separate from
      // the public metered xAI API catalog.
      if (providerId === 'grok' && await this.isGrokOAuthSubscriptionLane()) {
        const { grokModelCatalog } = await import('../languagemodels/GrokModelCatalog');
        const discovered = await grokModelCatalog.list({ forceRefresh: queryOptions.forceRefresh, accountId: 'oauth' });
        if (discovered.length > 0) {
          const mapped: ProviderModelInfo[] = discovered.map(model => ({
            ...this.modelInfo('grok', {
              id:            model.id,
              name:          model.name,
              description:   model.description,
              efforts:       model.efforts,
              defaultEffort: model.defaultEffort,
            }),
            ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
            source: 'private-endpoint' as const,
          }));
          if (!mapped.some(model => model.id === 'grok')) {
            mapped.push({
              ...this.modelInfo('grok', { id: 'grok', name: 'Auto (Grok picks)' }),
              source: 'private-endpoint' as const,
            });
          }
          this.logDiscoveredCatalog('grok', 'grok-subscription-proxy', mapped, queryOptions.forceRefresh === true);
          return mapped;
        }
        console.warn('[ModelProviderService] Live Grok subscription catalog empty; falling back to shared catalog');
      }
      const { sharedModelCatalog } = await import('../languagemodels/sharedModelCatalog');
      const models = await sharedModelCatalog.listModels(providerId);
      const mapped = models.filter(model => !model.capabilities?.task || /text.*generation|text-to-text|chat|completion|conversational/i.test(model.capabilities.task)).map(model => ({
        catalog: sharedModelCatalog.getStatus(),
        ...this.modelInfo(providerId, { id: model.id, name: model.name }),
        source: 'shared-model-catalog' as const,
        ...(model.provenance ? { provenance: model.provenance } : {}),
        ...(model.source ? { sourceReceipt: model.source } : {}),
        ...(model.provenance?.status === 'stale-unverified' ? { unverified: true } : {}),
        ...(model.maxContextWindow ? { maxContextWindow: model.maxContextWindow } : {}),
        ...(model.maxOutputTokens ? { maxOutputTokens: model.maxOutputTokens } : {}),
        ...(model.revision ? { catalogRevision: model.revision } : {}),
        ...(model.aliases ? { aliases: model.aliases } : {}),
        ...(model.capabilities ? { capabilities: model.capabilities } : {}),
        ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
        ...(model.minimumClientVersion ? { minimumClientVersion: model.minimumClientVersion } : {}),
        ...(model.supportedReasoningEfforts ? { efforts: model.supportedReasoningEfforts.map(id => ({ id })) } : {}),
        ...(model.defaultReasoningEffort ? { defaultEffort: model.defaultReasoningEffort } : {}),
        ...(model.selectionMode ? { selectionMode: model.selectionMode === 'auto' ? 'automatic' as const : model.selectionMode } : {}),
      }));
      this.logDiscoveredCatalog(providerId, 'shared-model-catalog', mapped, queryOptions.forceRefresh === true);
      return mapped;
    }
    if (!integration) {
      const cliModels = await this.getCliProviderModels(providerId, queryOptions);
      this.logDiscoveredCatalog(providerId, 'cli-catalog', cliModels, queryOptions.forceRefresh === true);
      return cliModels;
    }

    const modelProp = integration.properties?.find(p => p.key === 'model');
    if (!modelProp?.selectBoxId) {
      const cliModels = await this.getCliProviderModels(providerId, queryOptions);
      this.logDiscoveredCatalog(providerId, 'cli-catalog', cliModels, queryOptions.forceRefresh === true);
      return cliModels;
    }

    try {
      const integrationService = getIntegrationService();
      const accountId = await integrationService.getActiveAccountId(providerId).catch(() => '');
      const formVals = await integrationService.getFormValues(providerId, accountId);
      const formMap: Record<string, string> = {};
      for (const v of formVals) formMap[v.property] = v.value;

      if (queryOptions.liveOnly && providerId !== 'grok') {
        const { modelDiscoveryService } = await import('../languagemodels/ModelDiscoveryService');
        if (modelDiscoveryService.supportsProvider(providerId)) {
          const models = await modelDiscoveryService.fetchModelsForProvider(providerId, '', {
            accountId,
            baseUrl: formMap.base_url,
            region: formMap.region,
            liveOnly: true,
          });
          const mapped = models.map(model => this.modelInfo(providerId, { id: model.id, name: model.name, description: model.description }));
          this.logDiscoveredCatalog(providerId, 'live-discovery', mapped);
          return mapped;
        }
      }

      const selectBoxProvider = getSelectBoxProvider(modelProp.selectBoxId);
      const options = selectBoxProvider
        ? await selectBoxProvider.getOptions({ integrationId: providerId, accountId, formValues: formMap, liveOnly: true })
        : await integrationService.getSelectOptions(modelProp.selectBoxId, providerId, accountId, formMap);

      const mapped = options.map(opt => ({ ...this.modelInfo(providerId, { id: opt.value, name: opt.label, description: opt.description }), source: 'private-endpoint' as const }));
      this.logDiscoveredCatalog(providerId, 'private-endpoint', mapped);
      return mapped;
    } catch (err) {
      console.warn(`[ModelProviderService] Failed to fetch models for ${ providerId }:`, err);
      this.logDiscoveredCatalog(providerId, 'error', []);
      return [];
    }
  }

  private async getCliProviderModels(_providerId: string, _options: { forceRefresh?: boolean } = {}): Promise<ProviderModelInfo[]> {
    // Uncatalogued private providers require an explicit endpoint implementation.
    if (_providerId === 'antigravity') {
      const [{ antigravityModelCatalog }, { ANTIGRAVITY_MODEL }] = await Promise.all([
        import('../languagemodels/AntigravityModelCatalog'),
        import('../languagemodels/antigravityCliConfig'),
      ]);
      const discovered = await antigravityModelCatalog.list({ forceRefresh: _options.forceRefresh });
      const models = discovered.map(model => this.modelInfo(_providerId, model));
      return [...models, this.modelInfo(_providerId, ANTIGRAVITY_MODEL)];
    }

    return [];
  }

  async getProviderConfig(providerId: string): Promise<Record<string, string>> {
    try {
      const integrationService = getIntegrationService();
      const values = await integrationService.getFormValues(providerId);
      const config: Record<string, string> = {};
      for (const v of values) config[v.property] = v.value;
      return config;
    } catch {
      return {};
    }
  }

  // ── Mutations (the ONLY way state changes) ─────────────────────

  async selectModel(providerId: string, modelId: string): Promise<ModelProviderState> {
    const oldMode = this.state.modelMode;

    // Update in-memory state
    this.state.primaryProvider = providerId;
    this.state.activeModelId = modelId;
    this.state.modelMode = 'remote';

    // Persist to DB
    await this.persistState(providerId, modelId);

    // Notify everyone
    await this.broadcastChange();
    firstRunTrace('models', 'model selected', { providerId, modelId });

    return this.getState();
  }

  /** Adopt a provider discovered from synced vault data without writing back to that data. */
  private async adoptReconciledPrimary(providerId: string): Promise<void> {
    let existingModel = '';
    try {
      const values = await getIntegrationService().getFormValues(providerId);
      existingModel = values.find(value => value.property === 'model')?.value || '';
    } catch {
      // The provider can be selected before its synced form values are readable.
    }
    this.state.primaryProvider = providerId;
    this.state.activeModelId = existingModel;
    this.state.modelMode = 'remote';
    try {
      await SullaSettingsModel.set('primaryProvider', providerId, 'string');
      await SullaSettingsModel.set('modelMode', 'remote', 'string');
      await SullaSettingsModel.set('remoteProvider', providerId, 'string');
      await SullaSettingsModel.set('remoteModel', existingModel, 'string');
    } catch (error) {
      console.warn('[ModelProviderService] Could not persist reconciled primary provider locally:', error instanceof Error ? error.name : 'unknown');
    }
    await this.broadcastChange();
  }

  /**
   * Pick a usable primary provider from the accounts that actually exist.
   * During first run credentials may still be waiting in memory for the vault,
   * so pending credentials count as connected here and in the model picker.
   */
  async reconcilePrimaryProvider(preferPriority = false, explicitlySelectedProvider = ''): Promise<ModelProviderState> {
    const integrationService = getIntegrationService();
    const priority = ['claude-code', 'codex', 'grok'];
    const candidates = Object.values(integrations)
      .filter(i => i.category === 'AI Infrastructure' && !EXCLUDED_PROVIDER_IDS.includes(i.id))
      .map(i => i.id)
      .sort((a, b) => {
        const ai = priority.indexOf(a); const bi = priority.indexOf(b);
        return (ai < 0 ? priority.length : ai) - (bi < 0 ? priority.length : bi);
      });
    const connected = new Set<string>();
    let lookupUnknown = false;

    for (const providerId of candidates) {
      if (hasPendingCredential(providerId)) {
        connected.add(providerId);
        continue;
      }
      try {
        if (await integrationService.isAnyAccountConnected(providerId)) connected.add(providerId);
      } catch { lookupUnknown = true }
    }

    const selectedProvider = explicitlySelectedProvider && connected.has(explicitlySelectedProvider)
      ? explicitlySelectedProvider
      : (!preferPriority && connected.has(this.state.primaryProvider) ? this.state.primaryProvider : candidates.find(id => connected.has(id)));
    const reason = explicitlySelectedProvider && selectedProvider === explicitlySelectedProvider ? 'explicit'
      : selectedProvider === this.state.primaryProvider ? 'kept-primary' : selectedProvider ? 'connected-priority' : 'none';

    if (selectedProvider) {
      if (selectedProvider !== this.state.primaryProvider) await this.adoptReconciledPrimary(selectedProvider);
      else if (!this.state.activeModelId) {
        try {
          const values = await integrationService.getFormValues(selectedProvider);
          const existingModel = values.find(value => value.property === 'model')?.value || '';
          if (existingModel) {
            this.state.activeModelId = existingModel;
            await SullaSettingsModel.set('remoteModel', existingModel, 'string');
          }
        } catch {
          // Connection reconciliation must not fail when provider form values are unavailable.
        }
        await this.broadcastChange();
      }
      const fallback = candidates.find(id => connected.has(id) && id !== selectedProvider) || selectedProvider;
      if (!connected.has(this.state.secondaryProvider)) await this.setSecondaryProvider(fallback);
      firstRunTrace('models', 'providers reconciled', { candidates, connected: [...connected], lookupUnknown, primary: selectedProvider, secondary: this.state.secondaryProvider, reason });
      return this.getState();
    }

    // An empty result while the vault is locked or starting is not evidence
    // that the user's saved choice is disconnected. Never erase it.
    firstRunTrace('models', 'providers reconciled', { candidates, connected: [...connected], lookupUnknown, primary: this.state.primaryProvider, secondary: this.state.secondaryProvider, reason });
    if (lookupUnknown || this.state.primaryProvider) return this.getState();
    return this.getState();
  }

  async setSecondaryProvider(providerId: string): Promise<void> {
    this.state.secondaryProvider = providerId;
    await SullaSettingsModel.set('secondaryProvider', providerId, 'string');
    await this.broadcastChange();
    firstRunTrace('models', 'secondary provider selected', { providerId });
  }

  async setSecondaryModelId(modelId: string): Promise<void> {
    this.state.secondaryModelId = modelId;
    await SullaSettingsModel.set('secondaryModelId', modelId, 'string');
    await this.broadcastChange();
  }

  async setHeartbeatProvider(providerId: string): Promise<void> {
    this.state.heartbeatProvider = providerId;
    await SullaSettingsModel.set('heartbeatProvider', providerId, 'string');
    await this.broadcastChange();
  }

  async setSubconsciousProvider(providerId: string): Promise<void> {
    this.state.subconsciousProvider = providerId;
    await SullaSettingsModel.set('subconsciousProvider', providerId, 'string');

    // Keep saved exact pins; a provider change never authorizes a replacement model.
    await this.broadcastChange();
  }

  async setHeartbeatModelId(modelId: string): Promise<void> {
    this.state.heartbeatModelId = modelId;
    await SullaSettingsModel.set('heartbeatModelId', modelId, 'string');
    await this.broadcastChange();
  }

  async setSubconsciousModelId(modelId: string): Promise<void> {
    this.state.subconsciousModelId = modelId;
    await SullaSettingsModel.set('subconsciousModelId', modelId, 'string');
    await this.broadcastChange();
  }

  async updateProviderConfig(providerId: string, config: Record<string, string>): Promise<void> {
    const integrationService = getIntegrationService();
    const accountId = await integrationService.getActiveAccountId(providerId);

    for (const [property, value] of Object.entries(config)) {
      await integrationService.setIntegrationValue({
        integration_id: providerId,
        account_id:     accountId,
        property,
        value,
      });
    }
  }

  // ── Event subscription (main-process only, for LLMRegistry) ────

  onChange(listener: ChangeListener): () => void {
    this.changeListeners.push(listener);
    return () => {
      this.changeListeners = this.changeListeners.filter(l => l !== listener);
    };
  }

  /**
   * Forget one provider's remembered connection (or every provider's when no id is given)
   * and broadcast. Pass keepCliStatus when the caller just re-probed the CLI itself.
   * Without a providerId only connection memory is forgotten; CLI memory is per provider.
   */
  async notifyProviderConnectionChanged(providerId?: string, options: { keepCliStatus?: boolean } = {}): Promise<void> {
    if (providerId && !options.keepCliStatus) clearProviderCliStatus(providerId);
    this.forgetLastKnownConnections(providerId);
    await this.broadcastChange();
  }

  // ── Internal ───────────────────────────────────────────────────

  private async loadStateFromDB(): Promise<void> {
    this.state.primaryProvider = await SullaSettingsModel.get('primaryProvider', '');
    this.state.secondaryProvider = await SullaSettingsModel.get('secondaryProvider', '');
    this.state.heartbeatProvider = await SullaSettingsModel.get('heartbeatProvider', 'default');
    this.state.subconsciousProvider = await SullaSettingsModel.get('subconsciousProvider', 'default');
    this.state.secondaryModelId = await SullaSettingsModel.get('secondaryModelId', '');
    this.state.heartbeatModelId = await SullaSettingsModel.get('heartbeatModelId', 'fast');
    this.state.subconsciousModelId = await SullaSettingsModel.get('subconsciousModelId', 'fast');
    this.state.modelMode = 'remote';

    // Saved explicit pins survive catalog removals; runtime validation reports unavailability.

    // Load active model from the provider's integration form values
    try {
      const integrationService = getIntegrationService();
      const formValues = await integrationService.getFormValues(this.state.primaryProvider);
      const modelVal = formValues.find(v => v.property === 'model');
      this.state.activeModelId = modelVal?.value || await SullaSettingsModel.get('remoteModel', '');
    } catch {
      this.state.activeModelId = await SullaSettingsModel.get('remoteModel', '');
    }
    firstRunTrace('models', 'state loaded from DB', { primary: this.state.primaryProvider, model: this.state.activeModelId, secondary: this.state.secondaryProvider, secondaryModel: this.state.secondaryModelId });
  }

  private async persistState(providerId: string, modelId: string): Promise<void> {
    await SullaSettingsModel.set('primaryProvider', providerId, 'string');
    await SullaSettingsModel.set('modelMode', this.state.modelMode, 'string');

    // Write model into the provider's integration form values
    try {
      const integrationService = getIntegrationService();
      const accountId = await integrationService.getActiveAccountId(providerId);
      await integrationService.setIntegrationValue({
        integration_id: providerId,
        account_id:     accountId,
        property:       'model',
        value:          modelId,
      });
    } catch (err) {
      console.warn('[ModelProviderService] Failed to write model to IntegrationService:', err);
    }

    // Legacy settings sync
    await SullaSettingsModel.set('remoteProvider', providerId, 'string');
    await SullaSettingsModel.set('remoteModel', modelId, 'string');
  }

  private async broadcastChange(): Promise<void> {
    const state = this.getState();

    const legacyPayload = { model: state.activeModelId, type: 'remote' as const, provider: state.primaryProvider };

    // Notify all BrowserWindows
    try {
      const { BrowserWindow } = require('electron') as typeof import('electron');
      for (const win of BrowserWindow.getAllWindows()) {
        try {
          win.webContents.send('model-provider:state-changed', state);
          win.webContents.send('model-changed', legacyPayload);
        } catch { /* window may be closing */ }
      }
    } catch (err) {
      console.warn('[ModelProviderService] Failed to broadcast to windows:', err);
    }

    // Notify in-process listeners (LLMRegistry, etc.)
    for (const listener of this.changeListeners) {
      try {
        listener(state);
      } catch (err) {
        console.error('[ModelProviderService] Listener error:', err);
      }
    }
  }

  private registerIpcHandlers(): void {
    const { ipcMain } = require('electron') as typeof import('electron');

    ipcMain.handle('model-provider:get-state', () => {
      return this.getState();
    });

    ipcMain.handle('model-provider:get-providers', async() => {
      return this.getAvailableProviders();
    });

    // Metadata-only account list / active-account switch for the settings
    // window (the vault:* channels are restricted to the main-agent window).
    ipcMain.handle('model-provider:get-accounts', async(_event: unknown, providerId: string) => {
      const accounts = await getIntegrationService().getAccounts(String(providerId));
      return accounts.map(a => ({ accountId: a.account_id, label: a.label || a.account_id, active: !!a.active, connected: !!a.connected }));
    });

    ipcMain.handle('model-provider:set-active-account', async(_event: unknown, providerId: string, accountId: string) => {
      await getIntegrationService().setActiveAccount(String(providerId), String(accountId));
      this.forgetLastKnownConnections(String(providerId));
    });

    ipcMain.handle('model-provider:get-models', async(_event: unknown, providerId: string) => {
      return this.getModelsForProvider(providerId);
    });

    ipcMain.handle('model-provider:select-model', async(_event: unknown, providerId: string, modelId: string) => {
      return this.selectModel(providerId, modelId);
    });

    ipcMain.handle('model-provider:set-secondary', async(_event: unknown, providerId: string) => {
      return this.setSecondaryProvider(providerId);
    });

    ipcMain.handle('model-provider:set-secondary-model', async(_event: unknown, modelId: string) => {
      return this.setSecondaryModelId(modelId);
    });

    ipcMain.handle('model-provider:set-heartbeat', async(_event: unknown, providerId: string) => {
      return this.setHeartbeatProvider(providerId);
    });

    ipcMain.handle('model-provider:set-subconscious', async(_event: unknown, providerId: string) => {
      return this.setSubconsciousProvider(providerId);
    });

    ipcMain.handle('model-provider:set-heartbeat-model', async(_event: unknown, modelId: string) => {
      return this.setHeartbeatModelId(modelId);
    });

    ipcMain.handle('model-provider:set-subconscious-model', async(_event: unknown, modelId: string) => {
      return this.setSubconsciousModelId(modelId);
    });

    ipcMain.handle('model-provider:get-provider-config', async(_event: unknown, providerId: string) => {
      return this.getProviderConfig(providerId);
    });

    ipcMain.handle('model-provider:update-provider-config', async(_event: unknown, providerId: string, config: Record<string, string>) => {
      return this.updateProviderConfig(providerId, config);
    });
  }
}

// ── Singleton ────────────────────────────────────────────────────

let instance: ModelProviderService | null = null;

export function getModelProviderService(): ModelProviderService {
  if (!instance) {
    instance = new ModelProviderService();
  }
  return instance;
}

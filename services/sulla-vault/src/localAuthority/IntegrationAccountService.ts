// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerClaims, BrokerIntegrationAccountImportRequest, BrokerOAuthAccountRequest } from '../contracts.js';
import { isNativeOAuthIntegration } from '../oauthPolicy.js';
import { trustedOriginsForIntegration } from '../operationPolicy.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { CREDENTIAL_PROPERTY_PATTERN } from './LocalAuthorityLimits.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { ClerkAuthority, ClerkSavedPairRejectedError } from './ClerkAuthority.js';
import { HumanWebsiteLoginAccountProjector } from './HumanWebsiteLoginAccountProjector.js';
import { HumanWebsiteLoginPolicy } from './HumanWebsiteLoginPolicy.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

/**
 * Integration accounts: safe metadata reads, the active-account choice, Desktop-imported and
 * OAuth placeholder accounts, and the narrow backup-credential egress.
 * Moved verbatim from LocalVaultAuthority (E9); vault state lives on the host.
 */
export class IntegrationAccountService {
  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly humanWebsiteLoginProjector: HumanWebsiteLoginAccountProjector = new HumanWebsiteLoginAccountProjector(websiteLoginMetadata),
    private readonly humanWebsiteLoginPolicy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
  ) {}

  /** Narrow backup-only egress: personal items, fixed field allowlist, and a bound destination. */
  async backupCredentials(itemId:string,kind:'s3'|'nas',target:string):Promise<Record<string,string>> {
    const keys=this.host.requireKeys(); const generation=this.host.generation;
    if (!/^[0-9a-f-]{36}$/i.test(itemId)) throw new LocalVaultError('invalid_operation',400,'Backup credential ID is invalid');
    const item=(await this.host.itemRepository.findOwnedPersonalActive<ItemRow>([itemId,keys.userId])).rows[0];
    if (!item) throw new LocalVaultError('policy_denied',403,'Backup credential is unavailable');
    const plaintext=JSON.parse(await this.host.openItemText({version:1,ciphertext:item.ciphertext,encryptedItemKey:item.encrypted_item_key},keys.userKey,{itemId:item.id,ownerId:keys.userId})) as VaultItemPlaintext;
    const bound=BrokerCredentialFields.credentialField(plaintext,'backup_target');
    if (BrokerCredentialFields.credentialField(plaintext,'backup_kind')!==kind || bound!==target) throw new LocalVaultError('policy_denied',403,'Vault item must bind backup_kind and backup_target to this destination');
    const fields=kind==='s3'?['accessKeyId','secretAccessKey','sessionToken']:['username','password','domain'];
    const result:Record<string,string>={};
    for(const field of fields) { const value=BrokerCredentialFields.credentialField(plaintext,field); if(value) result[field]=value }
    if(kind==='s3' && (!result.accessKeyId || !result.secretAccessKey)) throw new LocalVaultError('credential_field_missing',400,'S3 backup credentials are incomplete');
    if(kind==='nas' && (!result.username || !result.password)) throw new LocalVaultError('credential_field_missing',400,'SMB backup credentials are incomplete');
    this.host.requireGeneration(generation);
    return result;
  }

  async integrationMetadata(
    callerId: string, token: string | undefined, integrationId: string, accountFilter?: string,
  ): Promise<import('../contracts.js').BrokerIntegrationMetadataResponse> {
    this.host.requireBrokerIdentity(callerId, token);
    return this.readIntegrationMetadata(integrationId, accountFilter);
  }

  /** Caller-scoped integration metadata read bound to the verified Desktop agent context. */
  async integrationMetadataForAgent(
    callerId: string,
    token: string | undefined,
    claims: BrokerClaims,
    integrationId: string,
    accountId?: string,
  ): Promise<import('../contracts.js').BrokerIntegrationMetadataResponse> {
    this.host.requireBrokerIdentity(callerId, token);
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(integrationId) ||
        (accountId !== undefined && (typeof accountId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(accountId)))) {
      throw new LocalVaultError('invalid_operation', 400, 'Agent metadata reference is invalid.');
    }
    // Agent-scoped discovery is limited to the two surfaces that authorize per agent inside
    // Vault: Clerk's default account and website logins. Other integrations stay settings-only.
    if (!(integrationId === 'clerk' && accountId === 'default') && integrationId !== 'website') {
      throw new LocalVaultError('invalid_operation', 400, 'Agent metadata is available only for the Clerk default account and website logins.');
    }
    const rawScope = claims?.credential_scope as unknown;
    if (!rawScope || typeof rawScope !== 'object' || Array.isArray(rawScope)) {
      throw new LocalVaultError('policy_denied', 403, 'Agent metadata is outside the signed credential scope.');
    }
    const scope = rawScope as BrokerClaims['credential_scope'] | undefined;
    if (!scope || scope.integration_id !== integrationId ||
        Object.keys(scope).some(key => key !== 'integration_id' && key !== 'account_id') ||
        (Object.hasOwn(scope, 'account_id') && (typeof scope.account_id !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(scope.account_id)))) {
      throw new LocalVaultError('policy_denied', 403, 'Agent metadata is outside the signed credential scope.');
    }
    if (scope.account_id && accountId !== undefined && accountId !== scope.account_id) {
      throw new LocalVaultError('policy_denied', 403, 'Agent metadata is outside the signed credential scope.');
    }
    const effectiveAccountId = scope.account_id ?? accountId;
    const keys = this.host.requireKeys();
    const generation = this.host.generation;
    if (claims?.sub !== keys.userId || typeof claims?.agent_id !== 'string' ||
        !/^[A-Za-z0-9_.:-]{1,80}$/.test(claims.agent_id) || typeof claims.pod_id !== 'string' || !claims.pod_id) {
      throw new LocalVaultError('invalid_caller_identity', 403, 'Clerk metadata requires verified agent claims for the unlocked principal.');
    }
    this.host.requireGeneration(generation);
    return this.readIntegrationMetadata(integrationId, effectiveAccountId, claims.agent_id, scope);
  }

  private async readIntegrationMetadata(
    integrationId: string, accountFilter?: string, requestingAgentId?: string, credentialScope?: BrokerClaims['credential_scope'],
  ): Promise<import('../contracts.js').BrokerIntegrationMetadataResponse> {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(integrationId)) {
      throw new LocalVaultError('invalid_operation', 400, 'Integration identifier is invalid');
    }
    const keys = this.host.requireKeys();
    const generation = this.host.generation;
    const result = await this.host.itemRepository.listIntegrationMetadata<ItemRow & { integration_ref: string | null; item_type?: string }>([
      keys.userId, integrationId, accountFilter ?? null, credentialScope?.integration_id ?? null, credentialScope?.account_id ?? null,
    ]);
    this.host.requireGeneration(generation);
    const active = await this.host.localStore.findActiveAccount<{ active_account_id: string | null }>(keys.userId, integrationId);
    this.host.requireGeneration(generation);
    // Human Login items have no integration_ref; they can be listed/fill-routed but must never
    // become the default integration account. Existing agent-saved active/default behavior stays.
    const availableIds = result.rows
      .filter(item => typeof item.integration_ref === 'string')
      .map(item => item.integration_ref!.slice(integrationId.length + 1));
    const configuredActive = active.rows[0]?.active_account_id;
    const decrypted = await Promise.all(result.rows.map(async item => {
      const plaintext = JSON.parse(await this.host.openItemText(
        { version: 1, ciphertext: item.ciphertext, encryptedItemKey: item.encrypted_item_key },
        keys.userKey,
        { itemId: item.id, ownerId: keys.userId },
      )) as VaultItemPlaintext;
      this.host.requireGeneration(generation);
      return { item, plaintext };
    }));
    // Without a chosen default, never fall back to a website login limited to named agents (for
    // example one an agent saved for itself): every caller of the default would see it as theirs.
    const fallbackIds = decrypted
      .filter(({ item, plaintext }) => typeof item.integration_ref === 'string' && !this.restrictedWebsiteLogin(integrationId, plaintext) &&
        !(integrationId === 'website' && this.websiteLoginMetadata.isHumanItemAccountId(item.integration_ref.slice(integrationId.length + 1))))
      .map(({ item }) => item.integration_ref!.slice(integrationId.length + 1));
    const activeAccountId = configuredActive && availableIds.includes(configuredActive) &&
      !(integrationId === 'website' && this.websiteLoginMetadata.isHumanItemAccountId(configuredActive))
      ? configuredActive
      : fallbackIds[0];
    const accountEntries = await Promise.all(decrypted.map(async({ item, plaintext }) => {
      const humanOwnedWebsite = integrationId === 'website' && item.collection_id === null && item.created_by_agent !== true;
      if (humanOwnedWebsite && item.integration_ref === null && item.item_type === 'login') {
        // Generic integration metadata is shared with settings and older
        // callers; it must never carry unscoped human item metadata to tools.
        if (!requestingAgentId) return null;
        const accountId = this.websiteLoginMetadata.accountIdForHumanItem(item.id);
        if (!accountId || availableIds.includes(accountId)) return null;
        const listLevel = this.humanWebsiteLoginPolicy.levelForListingFromCopies(item.agent_policy, plaintext.agentPolicy, requestingAgentId);
        if ((listLevel !== 'autofill' && listLevel !== 'full') ||
            this.humanWebsiteLoginPolicy.parse(item.agent_policy)?.askFirst ||
            this.humanWebsiteLoginPolicy.parse(plaintext.agentPolicy)?.askFirst) return null;
        // One malformed row is skipped; it never fails the whole listing (N09).
        try {
          return this.humanWebsiteLoginProjector.project(item, plaintext, activeAccountId, requestingAgentId) ?? null;
        } catch {
          return null;
        }
      }
      const accountId = typeof item.integration_ref === 'string' ? item.integration_ref.slice(integrationId.length + 1) : null;
      if (!accountId) return null;
      if (integrationId === 'website' && this.websiteLoginMetadata.isHumanItemAccountId(accountId)) return null;
      if (!item.integration_ref) return null;
      // The console writes integration-backed logins as apiKey. The website link
      // and creator provenance, not the display type, select the human policy.
      if (humanOwnedWebsite && item.integration_ref.startsWith('website/')) {
        if (!requestingAgentId || plaintext.integration?.integrationId !== 'website' ||
            plaintext.integration.accountId !== accountId ||
            !this.websiteLoginMetadata.allowsLinkedHumanAutofill(plaintext.integration.properties, requestingAgentId)) return null;
        const listLevel = this.humanWebsiteLoginPolicy.levelForListingFromCopies(item.agent_policy, plaintext.agentPolicy, requestingAgentId);
        const databasePolicy = this.humanWebsiteLoginPolicy.parse(item.agent_policy);
        const encryptedPolicy = this.humanWebsiteLoginPolicy.parse(plaintext.agentPolicy);
        if ((listLevel !== 'autofill' && listLevel !== 'full') || databasePolicy?.askFirst || encryptedPolicy?.askFirst) return null;
        try {
          return this.humanWebsiteLoginProjector.project(item, plaintext, activeAccountId, requestingAgentId) ?? null;
        } catch {
          return null;
        }
      }
      // A linked website login limited to named agents is visible only to those agents;
      // a malformed allow-list fails closed. Empty means every agent (Vault policy rule).
      if (integrationId === 'website' && requestingAgentId) {
        const allowList = this.websiteLoginMetadata.agentAllowListFrom(plaintext.integration?.properties?.agents);
        if (allowList === null || (Array.isArray(allowList) && allowList.length > 0 && !allowList.includes(requestingAgentId))) return null;
        // Every listed agent must be a valid identifier, and the effective policy must grant agents at all.
        if (Array.isArray(allowList) && !allowList.every(agentId => /^[A-Za-z0-9_.:-]{1,80}$/.test(agentId))) return null;
        const linkedPolicy = item.agent_policy ?? plaintext.agentPolicy;
        if (linkedPolicy?.mode !== 'agents' || plaintext.integration?.properties?.llm_access === 'none') return null;
      }
      const agentPolicy = item.agent_policy ?? plaintext.agentPolicy;
      if (integrationId === 'clerk' && requestingAgentId && Array.isArray(agentPolicy?.agents) &&
          agentPolicy.agents.length > 0 && !agentPolicy.agents.includes(requestingAgentId)) {
        throw new LocalVaultError(
          'clerk_agent_not_allowed', 403,
          `agent ${ requestingAgentId } is not allowed to use Clerk; SmokeJockey can allow it in Settings → Clerk`,
        );
      }
      const sourceProperties = plaintext.integration?.properties ?? {};
      const properties = BrokerCredentialFields.safeIntegrationMetadata(sourceProperties, integrationId);
      // Website login titles and integration properties can contain user-chosen text or stale
      // credential copies. Agent-facing metadata always uses a fixed label instead.
      if (integrationId === 'website') properties.account_label = 'Saved login';
      const explicitStatus = properties.connection_status?.toLowerCase();
      const hasCredential = Object.entries(sourceProperties)
        .some(([name, value]) => CREDENTIAL_PROPERTY_PATTERN.test(name) && typeof value === 'string' && value.length > 0);
      const credentialRequired = Object.keys(sourceProperties).some(name => CREDENTIAL_PROPERTY_PATTERN.test(name));
      return {
        accountId,
        label: integrationId === 'website' ? 'Saved login' : properties.account_label || accountId,
        connected: explicitStatus ? ['connected', 'true'].includes(explicitStatus) : hasCredential,
        credentialRequired,
        active: accountId === activeAccountId,
        revision: item.revision,
        properties,
        ...(integrationId === 'clerk' && !requestingAgentId
          ? {
          allowedAgentIds: Array.isArray(item.agent_policy?.agents)
            ? item.agent_policy.agents.filter((agentId): agentId is string => typeof agentId === 'string')
            : [],
          }
          : {}),
      };
    }));
    const accounts = accountEntries.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    this.host.requireGeneration(generation);
    // A scoped caller never learns an active account it cannot see.
    const visibleActive = typeof activeAccountId === 'string' && accounts.some(account => account.accountId === activeAccountId)
      ? activeAccountId
      : undefined;
    return { integrationId, activeAccountId: visibleActive, accounts: visibleActive ? accounts : accounts.map(account => ({ ...account, active: false })) };
  }

  /** A website login whose agents property names specific agents (or is malformed, so fails closed). */
  private restrictedWebsiteLogin(integrationId: string, plaintext: VaultItemPlaintext): boolean {
    if (integrationId !== 'website') return false;
    const allowList = this.websiteLoginMetadata.agentAllowListFrom(plaintext.integration?.properties?.agents);
    return allowList === null || (Array.isArray(allowList) && allowList.length > 0);
  }

  async setActiveIntegrationAccount(
    callerId: string, token: string | undefined, integrationId: string, accountId: string,
  ): Promise<import('../contracts.js').BrokerIntegrationMetadataResponse> {
    this.host.requireBrokerIdentity(callerId, token);
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(integrationId) || !/^[A-Za-z0-9._-]{1,128}$/.test(accountId)) {
      throw new LocalVaultError('invalid_operation', 400, 'Integration account identifier is invalid');
    }
    const keys = this.host.requireKeys();
    const generation = this.host.generation;
    const exists = await this.host.itemRepository.existsByIntegrationRefForActivation([keys.userId, `${ integrationId }/${ accountId }`]);
    this.host.requireGeneration(generation);
    if (!exists.rowCount) throw new LocalVaultError('invalid_operation', 404, 'Integration account is unavailable');
    await this.host.integrationStateRepository.upsert(keys.userId, integrationId, accountId);
    this.host.requireGeneration(generation);
    return this.host.integrationMetadata(callerId, token, integrationId);
  }

  /**
   * Create the empty account a first OAuth sign-in writes its tokens into.
   * oauth.exchange only updates an existing item, so without this a new
   * Codex/Grok sign-in had nowhere to land. Desktop identity only, built-in
   * OAuth integrations only, metadata only: no secret crosses this call.
   */
  async ensureOAuthAccount(
    callerId: string, token: string | undefined, integrationId: string, input: BrokerOAuthAccountRequest,
  ): Promise<import('../contracts.js').BrokerIntegrationMetadataResponse> {
    this.host.requireDesktopIdentity(callerId, token);
    const accountId = input?.accountId;
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(integrationId) || typeof accountId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(accountId)) {
      throw new LocalVaultError('invalid_operation', 400, 'Integration account identifier is invalid');
    }
    if (!isNativeOAuthIntegration(integrationId)) {
      throw new LocalVaultError('policy_denied', 403, 'Integration has no built-in OAuth sign-in');
    }
    const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 120) : accountId;
    const keys = this.host.requireKeys();
    const generation = this.host.generation;
    const integrationRef = `${ integrationId }/${ accountId }`;
    const exists = await this.host.itemRepository.existsByIntegrationRefForOAuth([keys.userId, integrationRef]);
    this.host.requireGeneration(generation);
    if (!exists.rowCount) {
      // Same default as the vault's guided Connect screen with "agents can use this" on.
      const policy = {
        mode: 'agents' as const, level: 'autofill' as const, agents: [], sites: [], expiresAt: null,
        askFirst: false, allowServerAgents: false,
      };
      const itemId = randomUUID();
      const plaintext: VaultItemPlaintext = {
        type: 'apiKey', name: label, agentPolicy: policy,
        integration: { integrationId, accountId, properties: { account_label: label } },
      };
      const encrypted = await this.host.sealItem(JSON.stringify(plaintext), keys.userKey, { itemId, ownerId: keys.userId });
      await this.host.runSecurityOperation(() => this.host.runTransaction(async client => {
        this.host.requireGeneration(generation);
        await this.host.itemRepository.insertOAuthAccount([itemId, keys.userId, encrypted.ciphertext, encrypted.encryptedItemKey, policy, integrationRef], client);
        await this.host.auditHumanAction(client, keys.userId, 'oauth_account_created', itemId, label);
        this.host.requireGeneration(generation);
      }));
    }
    return this.readIntegrationMetadata(integrationId, accountId);
  }

  /** Trusted Desktop handoff for credentials collected by first-run and Connect UI. */
  async importDesktopIntegrationAccount(
    callerId: string, token: string | undefined, integrationId: string, input: BrokerIntegrationAccountImportRequest,
  ): Promise<import('../contracts.js').BrokerIntegrationMetadataResponse> {
    this.host.requireDesktopIdentity(callerId, token);
    const accountId = String(input?.accountId ?? '').trim();
    const clerk = integrationId === 'clerk';
    const allowedAgentIds = input?.allowedAgentIds;
    if (allowedAgentIds !== undefined && (!clerk || !Array.isArray(allowedAgentIds) || allowedAgentIds.length > 500 ||
        allowedAgentIds.some(agentId => typeof agentId !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(agentId)) ||
        new Set(allowedAgentIds).size !== allowedAgentIds.length)) {
      throw new LocalVaultError('invalid_operation', 400, 'The Clerk agent allow list is invalid.');
    }
    if (clerk && accountId !== 'default') throw new LocalVaultError('invalid_operation', 400, 'Clerk has one integration account.');
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(integrationId) || !/^[A-Za-z0-9._-]{1,128}$/.test(accountId)) {
      throw new LocalVaultError('invalid_operation', 400, 'Integration account identifier is invalid');
    }
    if (!input.values || typeof input.values !== 'object' || Array.isArray(input.values)) {
      throw new LocalVaultError('invalid_operation', 400, 'Integration account values are invalid');
    }
    const values: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [property, value] of Object.entries(input.values)) {
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(property) || typeof value !== 'string') {
        throw new LocalVaultError('invalid_operation', 400, 'Integration account value is invalid');
      }
      values[property] = value;
    }
    const label = typeof input.label === 'string' && input.label.trim()
      ? input.label.trim().slice(0, 120)
      : (values.account_label || accountId);
    if (!clerk) {
      values.account_label = label;
      if (input.connected !== undefined) values.connection_status = input.connected ? 'connected' : 'disconnected';
    }

    const keys = this.host.requireKeys();
    const generation = this.host.generation;
    const integrationRef = `${ integrationId }/${ accountId }`;
    const existing = await this.host.itemRepository.findOwnedIntegrationAccount<ItemRow>([keys.userId, integrationRef]);
    this.host.requireGeneration(generation);
    const itemId = existing.rows[0]?.id ?? randomUUID();
    let plaintext: VaultItemPlaintext;
    let previousClerkValues: Record<string, string> = {};
    if (existing.rowCount) {
      const row = existing.rows[0];
      plaintext = JSON.parse(await this.host.openItemText(
        { version: 1, ciphertext: row.ciphertext, encryptedItemKey: row.encrypted_item_key },
        keys.userKey, { itemId, ownerId: keys.userId },
      )) as VaultItemPlaintext;
      plaintext.integration ??= { integrationId, accountId, properties: {} };
      if (clerk) previousClerkValues = plaintext.integration.properties;
      else plaintext.integration.properties = { ...plaintext.integration.properties, ...values };
      plaintext.name = label;
    } else {
      const sites = trustedOriginsForIntegration(integrationId);
      if (['custom', 'azure-openai'].includes(integrationId) && (values.base_url || values.resource_url)) {
        try {
          const baseUrl = new URL(values.base_url || values.resource_url);
          const hostname = baseUrl.hostname.toLowerCase();
          const azureHost = integrationId !== 'azure-openai' || ['.openai.azure.com', '.services.ai.azure.com', '.cognitiveservices.azure.com'].some(suffix => hostname.endsWith(suffix));
          if (baseUrl.protocol === 'https:' && hostname && azureHost) sites.push(hostname);
        } catch { /* invalid base URLs are rejected when used; never grant a site here */ }
      }
      if (integrationId === 'vertex-ai' && values.region) {
        const region = values.region.toLowerCase();
        if (/^[a-z]+-[a-z]+\d$/.test(region)) sites.push(`${ region }-aiplatform.googleapis.com`);
      }
      const policy = {
        mode: 'agents' as const, level: 'autofill' as const, agents: [], sites: [...new Set(sites)],
        expiresAt: null, askFirst: false, allowServerAgents: false,
      };
      plaintext = {
        type: 'apiKey', name: label, agentPolicy: policy,
        integration: { integrationId, accountId, properties: values },
      };
    }
    if (clerk && allowedAgentIds !== undefined) {
      const policy = (existing.rows[0]?.agent_policy ?? plaintext.agentPolicy) ?? {
        mode: 'agents' as const,
        level: 'autofill' as const,
        agents: [],
        sites: [],
        expiresAt: null,
        askFirst: false,
        allowServerAgents: false,
      };
      plaintext.agentPolicy = { ...policy, agents: [...allowedAgentIds] };
    }
    const persist = async() => {
      const encrypted = await this.host.sealItem(JSON.stringify(plaintext), keys.userKey, { itemId, ownerId: keys.userId });
      await this.host.runSecurityOperation(() => this.host.runTransaction(async client => {
        this.host.requireGeneration(generation);
        if (existing.rowCount) {
          const row = existing.rows[0];
          const updated = allowedAgentIds !== undefined
            ? await this.host.itemRepository.updateIntegrationCiphertextAndPolicyIfRevision([
              encrypted.ciphertext, encrypted.encryptedItemKey, plaintext.agentPolicy, itemId, row.revision,
            ], client)
            : await this.host.itemRepository.updateIntegrationCiphertextIfRevision([
              encrypted.ciphertext, encrypted.encryptedItemKey, itemId, row.revision,
            ], client);
          if (!updated.rowCount) throw new LocalVaultError('invalid_operation', 409, 'Vault item changed; retry');
        } else {
          await this.host.itemRepository.insertIntegrationAccount([itemId, keys.userId, encrypted.ciphertext, encrypted.encryptedItemKey, plaintext.agentPolicy, integrationRef], client);
        }
        if (input.active !== false) {
          await this.host.integrationStateRepository.upsertImported(keys.userId, integrationId, accountId, client);
        }
        await this.host.auditHumanAction(client, keys.userId, existing.rowCount ? 'integration_account_updated' : 'integration_account_created', itemId, label);
      }));
    };

    if (clerk) {
      const authority = new ClerkAuthority(this.host);
      try {
        const verified = await authority.verifySettings(values, previousClerkValues, generation, input.connected === false);
        plaintext.integration = {
          integrationId,
          accountId,
          properties: {
            ...verified,
            account_label:     'Clerk',
            connection_status: verified.staging_instance_id || verified.production_instance_id ? 'connected' : 'disconnected',
          },
        };
      } catch (error) {
        if (!(error instanceof ClerkSavedPairRejectedError) || !existing.rowCount) throw error;
        const properties = { ...previousClerkValues };
        delete properties[`${ error.environment }_secret_key`];
        delete properties[`${ error.environment }_instance_id`];
        delete properties[`${ error.environment }_warning`];
        const connected = ['staging', 'production'].some(environment =>
          properties[`${ environment }_publishable_key`] && properties[`${ environment }_secret_key`] && properties[`${ environment }_instance_id`],
        );
        plaintext.integration = {
          integrationId,
          accountId,
          properties: {
            ...properties,
            account_label: 'Clerk',
            connection_status: connected ? 'connected' : 'disconnected',
          },
        };
        await persist();
        throw error;
      }
    }
    await persist();
    this.host.requireGeneration(generation);
    return this.readIntegrationMetadata(integrationId, accountId);
  }
}

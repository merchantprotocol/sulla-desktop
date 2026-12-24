// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type {
  BrokerClaims,
  BrokerIntegrationAccountImportRequest,
  BrokerIntegrationPresenceResponse,
  BrokerOAuthAccountRequest,
} from '../contracts.js';
import { isNativeOAuthIntegration } from '../oauthPolicy.js';
import { trustedOriginsForIntegration } from '../operationPolicy.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { BROKER_IDENTIFIER_PATTERN, UUID_PATTERN } from './LocalAuthorityLimits.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { ClerkAuthority, ClerkSavedPairRejectedError } from './ClerkAuthority.js';
import { IntegrationAccountMetadataReader } from './IntegrationAccountMetadataReader.js';
import { SealedIntegrationPolicy } from './SealedIntegrationPolicy.js';
import { TwilioCredentialFormat } from './TwilioCredentialFormat.js';

/**
 * Integration accounts: safe metadata reads, the active-account choice, Desktop-imported and
 * OAuth placeholder accounts, and the narrow backup-credential egress.
 * Moved verbatim from LocalVaultAuthority (E9); vault state lives on the host.
 */
export class IntegrationAccountService {
  private static readonly OAUTH_PINNED_ORIGIN_INTEGRATIONS: ReadonlySet<string> = new Set(['birch']);

  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly metadataReader: IntegrationAccountMetadataReader = new IntegrationAccountMetadataReader(host),
    private readonly sealedPolicy: SealedIntegrationPolicy = new SealedIntegrationPolicy(),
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
    return this.metadataReader.read(integrationId, accountFilter);
  }

  /** Integration metadata read for the unlocked owner. */
  async integrationMetadataForAgent(
    callerId: string,
    token: string | undefined,
    claims: BrokerClaims | undefined,
    integrationId: string,
    accountId?: string,
  ): Promise<import('../contracts.js').BrokerIntegrationMetadataResponse> {
    this.host.requireBrokerIdentity(callerId, token);
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(integrationId) ||
        (accountId !== undefined && (typeof accountId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(accountId)))) {
      throw new LocalVaultError('invalid_operation', 400, 'Agent metadata reference is invalid.');
    }
    // Agent-scoped discovery is limited to the surfaces that authorize per agent inside
    // Vault: Clerk's default account, Twilio accounts, and website logins. Other integrations stay settings-only.
    if (!(integrationId === 'clerk' && accountId === 'default') && integrationId !== 'website' && integrationId !== 'twilio') {
      throw new LocalVaultError('invalid_operation', 400, 'Agent metadata is available only for the Clerk default account, Twilio accounts, and website logins.');
    }
    let effectiveAccountId = accountId;
    if (integrationId === 'twilio') {
      const keys = this.host.requireKeys();
      if (!claims || claims.sub !== keys.userId) {
        throw new LocalVaultError('invalid_caller_identity', 403, 'Broker principal is not unlocked');
      }
      if (typeof claims.agent_id !== 'string' || !BROKER_IDENTIFIER_PATTERN.test(claims.agent_id) ||
          typeof claims.pod_id !== 'string' || !BROKER_IDENTIFIER_PATTERN.test(claims.pod_id)) {
        throw new LocalVaultError('invalid_caller_identity', 403, 'Broker caller identity is invalid');
      }
      if (claims.on_server !== undefined && typeof claims.on_server !== 'boolean') {
        throw new LocalVaultError('invalid_caller_identity', 403, 'Broker caller identity is invalid');
      }
      if (claims.credential_scope !== undefined) {
        if (typeof claims.credential_scope !== 'object' || claims.credential_scope === null || Array.isArray(claims.credential_scope) ||
            claims.credential_scope.integration_id !== 'twilio') {
          throw new LocalVaultError('invalid_caller_identity', 403, 'Broker credential scope does not permit Twilio metadata.');
        }
        const scopedAccountId = claims.credential_scope.account_id;
        if (scopedAccountId !== undefined) {
          if (typeof scopedAccountId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(scopedAccountId) ||
              (accountId !== undefined && scopedAccountId !== accountId)) {
            throw new LocalVaultError('invalid_caller_identity', 403, 'Broker credential scope does not permit this Twilio account.');
          }
          effectiveAccountId = scopedAccountId;
        }
      }
    }
    const requestingAgentId = typeof claims?.agent_id === 'string' ? claims.agent_id : undefined;
    return this.metadataReader.read(integrationId, effectiveAccountId, requestingAgentId, claims?.on_server === true);
  }

  /**
   * Secret-free exact-account dynamic presence read for a verified agent caller.
   * Rejects sealed/reserved integrations pre-decrypt and requires strict exact-account scope.
   */
  async integrationPresenceForAgent(
    callerId: string,
    token: string | undefined,
    claims: BrokerClaims | undefined,
    integrationId: string,
    accountId: string,
    excludedPropertyNames: readonly string[] = [],
  ): Promise<BrokerIntegrationPresenceResponse> {
    this.host.requireBrokerIdentity(callerId, token);
    const canonicalIntegrationId = this.sealedPolicy.canonicalizeIntegrationId(integrationId);
    const validatedAccountId = this.sealedPolicy.validateAccountId(accountId);
    if (!Array.isArray(excludedPropertyNames) || excludedPropertyNames.length > 512 ||
        excludedPropertyNames.some(name => typeof name !== 'string' || !SealedIntegrationPolicy.IDENTIFIER_PATTERN.test(name))) {
      throw new LocalVaultError('invalid_operation', 400, 'Excluded property names are invalid.');
    }
    this.sealedPolicy.assertIntegrationAllowedForPresence(canonicalIntegrationId);

    const keys = this.host.requireKeys();
    if (!claims || typeof claims !== 'object' || Array.isArray(claims) ||
        typeof claims.sub !== 'string' || !UUID_PATTERN.test(claims.sub) || claims.sub !== keys.userId) {
      throw new LocalVaultError('invalid_caller_identity', 403, 'Broker principal is not unlocked');
    }
    if (typeof claims.agent_id !== 'string' || !BROKER_IDENTIFIER_PATTERN.test(claims.agent_id) ||
        typeof claims.pod_id !== 'string' || !BROKER_IDENTIFIER_PATTERN.test(claims.pod_id)) {
      throw new LocalVaultError('invalid_caller_identity', 403, 'Broker caller identity is invalid');
    }
    if (claims.on_server !== undefined && typeof claims.on_server !== 'boolean') {
      throw new LocalVaultError('invalid_caller_identity', 403, 'Broker caller identity is invalid');
    }

    const rawScope = claims.credential_scope as unknown;
    if (!rawScope || typeof rawScope !== 'object' || Array.isArray(rawScope)) {
      throw new LocalVaultError('policy_denied', 403, 'Verified exact-account scope is required for presence reads.');
    }
    const scopeFields = rawScope as Record<string, unknown>;
    const scopeKeys = Object.keys(scopeFields);
    if (scopeKeys.length !== 2 ||
        !Object.hasOwn(scopeFields, 'integration_id') ||
        !Object.hasOwn(scopeFields, 'account_id') ||
        scopeFields.integration_id === '*' ||
        scopeFields.account_id === '*' ||
        scopeFields.integration_id !== canonicalIntegrationId ||
        scopeFields.account_id !== validatedAccountId) {
      throw new LocalVaultError('policy_denied', 403, 'Verified account scope does not match this presence read.');
    }

    return this.metadataReader.readPresence(
      canonicalIntegrationId,
      validatedAccountId,
      claims.agent_id,
      excludedPropertyNames,
      claims.on_server === true,
    );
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
    const humanItemId = integrationId === 'website' ? this.metadataReader.humanItemIdFromAccountId(accountId) : null;
    const humanItem = humanItemId
      ? await this.host.itemRepository.findOwnedHumanWebsiteLogin<ItemRow>([humanItemId, keys.userId])
      : { rowCount: 0 };
    this.host.requireGeneration(generation);
    if (!exists.rowCount && !humanItem.rowCount) throw new LocalVaultError('invalid_operation', 404, 'Integration account is unavailable');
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
      const sites = IntegrationAccountService.OAUTH_PINNED_ORIGIN_INTEGRATIONS.has(integrationId)
        ? [...new Set(trustedOriginsForIntegration(integrationId))]
        : [];
      const policy = {
        mode: 'agents' as const, level: 'autofill' as const, agents: [], sites, expiresAt: null,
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
    return this.metadataReader.read(integrationId, accountId);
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
      let mergedValues = values;
      if (integrationId === 'twilio') {
        const twilioFormat = new TwilioCredentialFormat();
        twilioFormat.validateImportValues(values, plaintext.integration.properties, input.connected !== false);
        mergedValues = twilioFormat.normalizeImportValues(values);
      }
      if (clerk) previousClerkValues = plaintext.integration.properties;
      else plaintext.integration.properties = { ...plaintext.integration.properties, ...mergedValues };
      plaintext.name = label;
    } else {
      let initialValues = values;
      if (integrationId === 'twilio') {
        const twilioFormat = new TwilioCredentialFormat();
        twilioFormat.validateImportValues(values, {}, input.connected !== false);
        initialValues = twilioFormat.normalizeImportValues(values);
      }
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
        integration: { integrationId, accountId, properties: initialValues },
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
    return this.metadataReader.read(integrationId, accountId);
  }
}

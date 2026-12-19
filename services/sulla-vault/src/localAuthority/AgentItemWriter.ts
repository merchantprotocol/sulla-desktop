// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomBytes, randomUUID } from 'node:crypto';

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type {
  BrokerClaims,
  BrokerIntegrationCredentialWriteRequest,
  BrokerVaultItemUpdateRequest,
  BrokerVaultItemWriteRequest,
  BrokerVaultItemWriteResponse,
} from '../contracts.js';
import type { Queryable } from '../db.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import {
  BROKER_IDENTIFIER_PATTERN,
  CREDENTIAL_PROPERTY_PATTERN,
  MAX_CREDENTIAL_BYTES,
  UUID_PATTERN,
} from './LocalAuthorityLimits.js';
import type { ItemRow, UnlockedKeys } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { TwilioCredentialFormat } from './TwilioCredentialFormat.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

/**
 * Broker-side writes by agents: create/update vault items and integration credentials,
 * bound to the signed caller claims and recorded in the agent audit trail.
 * Moved verbatim from LocalVaultAuthority (E9); vault state lives on the host.
 */
export class AgentItemWriter {
  private static readonly WALLET_IDENTIFIERS: ReadonlySet<string> = new Set(['crypto-wallet', 'crypto_wallet', 'wallet']);
  private static readonly SULLA_CLOUD_IDENTIFIERS: ReadonlySet<string> = new Set(['sulla-cloud', 'sulla_cloud']);
  private static readonly BACKUP_IDENTIFIERS: ReadonlySet<string> = new Set(['s3-backup', 's3_backup', 'nas-backup', 'nas_backup']);
  private static readonly BACKUP_METADATA_KEYS: ReadonlySet<string> = new Set(['backup_kind', 'backup_target']);
  private static readonly URL_REDIRECT_PROPERTIES: ReadonlySet<string> = new Set([
    'base_url', 'resource_url', 'gateway_url', 'server_url',
  ]);
  private static readonly SECRET_PROPERTY_NAMES: ReadonlySet<string> = new Set([
    'api_key', 'token', 'secret', 'password', 'auth_token',
    'api_key_secret', 'access_token', 'refresh_token', 'client_secret',
  ]);
  private static readonly CAMEL_SECRET_PROPERTY_PATTERN = /(?:Token|Key|Secret|Password|Credential)$/;
  private static readonly UNSUPPORTED_AGENT_UPDATE_TYPES: ReadonlySet<string> = new Set(['card', 'identity', 'sshkey']);

  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly twilioFormat: TwilioCredentialFormat = new TwilioCredentialFormat(),
  ) {}

  private validateAgentWriteClaims(claims: BrokerClaims, callerId: string, token: string | undefined): UnlockedKeys {
    this.host.requireBrokerIdentity(callerId, token);
    const validIdentifier = (value: unknown) => typeof value === 'string' && BROKER_IDENTIFIER_PATTERN.test(value);
    if (!claims || !UUID_PATTERN.test(claims.sub) || !validIdentifier(claims.agent_id) || !validIdentifier(claims.pod_id)) {
      throw new LocalVaultError('invalid_caller_identity', 400, 'Broker caller identity is invalid');
    }
    const keys = this.host.requireKeys();
    if (claims.sub !== keys.userId) throw new LocalVaultError('invalid_caller_identity', 403, 'Broker principal is not unlocked');
    return keys;
  }

  private normalizedIdentifier(value: unknown): string {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
  }

  private integrationRefPrefix(integrationRef: string | null | undefined): string {
    if (typeof integrationRef !== 'string') return '';
    const trimmed = integrationRef.trim();
    if (!trimmed) return '';
    const slashIndex = trimmed.indexOf('/');
    const prefix = slashIndex === -1 ? trimmed : trimmed.slice(0, slashIndex);
    return prefix.trim().toLowerCase();
  }

  private assertNotReservedOrSealed(value: unknown): void {
    const normalized = this.normalizedIdentifier(value);
    if (!normalized) return;
    if (normalized === 'clerk') {
      throw new LocalVaultError('policy_denied', 403, 'Clerk credentials can only be changed in Desktop Integrations.');
    }
    if (AgentItemWriter.WALLET_IDENTIFIERS.has(normalized)) {
      throw new LocalVaultError('policy_denied', 403, 'Crypto-wallet items are sealed and cannot be modified by agents');
    }
    if (AgentItemWriter.SULLA_CLOUD_IDENTIFIERS.has(normalized)) {
      throw new LocalVaultError('policy_denied', 403, 'Sulla Cloud credentials cannot be modified by agents');
    }
    if (AgentItemWriter.BACKUP_IDENTIFIERS.has(normalized)) {
      throw new LocalVaultError('policy_denied', 403, 'Backup credentials cannot be modified by agents');
    }
  }

  /** Pre-decrypt checks run before openItemText so sealed wallet ciphertext is never decrypted. */
  private assertRowModifiablePreDecrypt(row: ItemRow): void {
    this.assertNotReservedOrSealed(row.item_type);
    this.assertNotReservedOrSealed(this.integrationRefPrefix(row.integration_ref));
    if (row.collection_id != null) {
      throw new LocalVaultError('policy_denied', 403, 'Collection items cannot be modified by agents');
    }
    if (row.agent_policy?.mode === 'only_me') {
      throw new LocalVaultError('policy_denied', 403, 'Only the owner can modify this item');
    }
  }

  private hasBackupBindingMetadata(item: VaultItemPlaintext): boolean {
    const isBackupKey = (value: unknown): boolean => AgentItemWriter.BACKUP_METADATA_KEYS.has(this.normalizedIdentifier(value));
    const properties = item.integration?.properties;
    if (properties && typeof properties === 'object' && Object.keys(properties).some(key => isBackupKey(key))) {
      return true;
    }
    const lists: unknown[] = [item.fields, item.customFields];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const candidate = entry as Record<string, unknown>;
        if (isBackupKey(candidate.name) || isBackupKey(candidate.label) || isBackupKey(candidate.key)) {
          return true;
        }
      }
    }
    return false;
  }

  private assertDecryptedItemModifiable(item: VaultItemPlaintext): void {
    this.assertNotReservedOrSealed(item.type);
    this.assertNotReservedOrSealed(item.integration?.integrationId);
    if (item.agentPolicy?.mode === 'only_me') {
      throw new LocalVaultError('policy_denied', 403, 'Only the owner can modify this item');
    }
    if (this.hasBackupBindingMetadata(item)) {
      throw new LocalVaultError('policy_denied', 403, 'Backup credentials cannot be modified by agents');
    }
  }

  private isWebsiteIntegrationItem(row: ItemRow, item: VaultItemPlaintext): boolean {
    const refIsWebsite = typeof row.integration_ref === 'string' && row.integration_ref.toLowerCase().startsWith('website/');
    const itemIsWebsite = this.normalizedIdentifier(item.integration?.integrationId) === 'website';
    return refIsWebsite || itemIsWebsite;
  }

  private isCredentialLikeProperty(key: string): boolean {
    return AgentItemWriter.SECRET_PROPERTY_NAMES.has(key.toLowerCase()) ||
      CREDENTIAL_PROPERTY_PATTERN.test(key) ||
      AgentItemWriter.CAMEL_SECRET_PROPERTY_PATTERN.test(key);
  }

  private holdsIntegrationSecret(item: VaultItemPlaintext): boolean {
    if (typeof item.password === 'string' && item.password.length > 0) return true;
    const properties = item.integration?.properties;
    if (!properties || typeof properties !== 'object') return false;
    return Object.entries(properties).some(([key, value]) =>
      typeof value === 'string' && value.length > 0 && this.isCredentialLikeProperty(key),
    );
  }

  private hasConfiguredPolicySites(row: ItemRow, item: VaultItemPlaintext): boolean {
    const effectivePolicy = row.agent_policy ?? item.agentPolicy;
    return Array.isArray(effectivePolicy?.sites) &&
      effectivePolicy.sites.some(site => typeof site === 'string' && site.trim().length > 0);
  }

  private validateAndNormalizeCredentialValue(integrationId: string, property: string, rawValue: unknown): string {
    if (typeof rawValue !== 'string' || Buffer.byteLength(rawValue, 'utf8') > MAX_CREDENTIAL_BYTES) {
      throw new LocalVaultError('invalid_operation', 400, 'Credential value is invalid');
    }
    if (integrationId.toLowerCase() !== 'twilio') return rawValue;
    if (property === 'api_key_sid') {
      if (rawValue !== '' && !this.twilioFormat.isApiKeySid(rawValue)) {
        throw new LocalVaultError('invalid_operation', 400, 'Twilio api_key_sid is invalid (must match SK followed by 32 hex characters).');
      }
      return rawValue;
    }
    if (property === 'api_key_secret') {
      if (rawValue !== '' && !this.twilioFormat.isApiKeySecret(rawValue)) {
        throw new LocalVaultError('invalid_operation', 400, 'Twilio api_key_secret is invalid (must be 16-128 alphanumeric characters).');
      }
      return rawValue;
    }
    const incoming = Object.create(null) as Record<string, string>;
    incoming[property] = rawValue;
    this.twilioFormat.validateImportValues(incoming, {}, false);
    return this.twilioFormat.normalizeImportValues(incoming)[property] ?? rawValue;
  }

  private validateUpdateInputs(input: BrokerVaultItemUpdateRequest): void {
    if (input.password !== undefined && input.generate === true) {
      throw new LocalVaultError('invalid_operation', 400, 'Provide password or generate:true, not both');
    }
    if (input.title !== undefined) {
      if (typeof input.title !== 'string') {
        throw new LocalVaultError('invalid_operation', 400, 'Item title is invalid');
      }
      const trimmed = input.title.trim();
      if (!trimmed || trimmed.length > 200) {
        throw new LocalVaultError('invalid_operation', 400, 'Item title is invalid');
      }
    }
    if (input.password !== undefined) {
      if (typeof input.password !== 'string' || !input.password || Buffer.byteLength(input.password, 'utf8') > MAX_CREDENTIAL_BYTES) {
        throw new LocalVaultError('invalid_operation', 400, 'Password is invalid');
      }
    }
    if (input.tags !== undefined && !Array.isArray(input.tags)) {
      throw new LocalVaultError('invalid_operation', 400, 'Item tags must be an array');
    }
  }

  /** Use the returned item UUID as its website account reference; non-website items stay plain. */
  private websiteAccountIdFor(url: string | undefined, itemId: string): string | null {
    const site = this.websiteLoginMetadata.sitePartsFrom(url);
    if (!site) return null;
    return itemId;
  }

  /** The fill path reads integration properties first, so login fields live there as well. */
  private websiteLoginProperties(item: VaultItemPlaintext): Record<string, string> {
    const properties: Record<string, string> = {
      website_url:   String(item.uris?.[0]?.uri ?? ''),
      account_label: item.name,
    };
    if (item.username) properties.username = String(item.username);
    if (item.password) properties.password = String(item.password);
    return properties;
  }

  /** A username or password on the login, in its fields or its website properties. */
  private holdsLoginSecret(item: VaultItemPlaintext): boolean {
    const properties = item.integration?.properties ?? {};
    return [item.username, item.password, properties.username, properties.password]
      .some(value => typeof value === 'string' && value.length > 0);
  }

  private isPermissiveUriMatch(match: unknown): boolean {
    return match === undefined || match === null || match === 'default' || match === 'domain' || match === 'host';
  }

  /**
   * An agent may change the path of a website login but never move it to another host or port:
   * the fill path would then put the stored password on a page the agent chose. Human-created
   * logins also refuse HTTPS-to-HTTP downgrades, restrictive URI match rules, and multi-host sets.
   */
  private validateWebsiteLoginUrlChange(
    existingUris: VaultItemPlaintext['uris'],
    existingWebsiteUrl: unknown,
    nextUrl: unknown,
    holdsSecret: boolean,
    isHumanCreated: boolean,
  ): void {
    if (!this.websiteLoginMetadata.sitePartsFrom(nextUrl)) {
      throw new LocalVaultError('invalid_operation', 400, 'Website login URL must be http or https');
    }
    if (Array.isArray(existingUris) && existingUris.length > 0) {
      if (existingUris.some(entry => !this.isPermissiveUriMatch((entry as { match?: unknown } | null | undefined)?.match))) {
        throw new LocalVaultError('policy_denied', 403, 'Agents may not change the URL of a website login with a restrictive URI match rule');
      }
      const firstUri = (existingUris[0] as { uri?: unknown } | null | undefined)?.uri;
      if (!this.websiteLoginMetadata.sitePartsFrom(firstUri)) {
        throw new LocalVaultError('policy_denied', 403, 'Agents may not overwrite a non-web primary URI on a website login');
      }
    }
    const existingWebUrls: string[] = [];
    const hostPorts = new Set<string>();
    const addCandidate = (candidate: unknown, includeInvalidNonEmpty: boolean): void => {
      if (typeof candidate !== 'string' || candidate.trim() === '') return;
      const parts = this.websiteLoginMetadata.sitePartsFrom(candidate);
      if (parts) {
        existingWebUrls.push(candidate);
        hostPorts.add(`${ parts.hostname }|${ parts.port }`);
      } else if (includeInvalidNonEmpty) {
        existingWebUrls.push(candidate);
      }
    };
    addCandidate(existingWebsiteUrl, true);
    if (Array.isArray(existingUris)) {
      for (const entry of existingUris) {
        const uri = entry && typeof entry === 'object' ? (entry as { uri?: unknown }).uri : undefined;
        addCandidate(uri, false);
      }
    }
    if (hostPorts.size > 1) {
      throw new LocalVaultError('policy_denied', 403, 'Agents may not change the URL of a website login spanning multiple hosts or ports');
    }
    if (existingWebUrls.length === 0) {
      if (holdsSecret) {
        throw new LocalVaultError('policy_denied', 403, 'Set website_url before the username or password; a website login that holds a secret keeps its host');
      }
      return;
    }
    for (const currentUrl of existingWebUrls) {
      const matches = isHumanCreated
        ? this.websiteLoginMetadata.matchesHumanLoginSite(currentUrl, nextUrl)
        : this.websiteLoginMetadata.matchesSite(currentUrl, nextUrl);
      if (!matches) {
        throw new LocalVaultError('policy_denied', 403, 'Agents may not move a website login to another host or port; the human can change it in the vault');
      }
    }
  }

  private replaceFirstUri(existingUris: VaultItemPlaintext['uris'], nextUrl: string): NonNullable<VaultItemPlaintext['uris']> {
    return existingUris?.length
      ? [{ ...existingUris[0], uri: nextUrl }, ...existingUris.slice(1)]
      : [{ uri: nextUrl }];
  }

  /** agentPolicy.sites names the website login's host, so the policy shows where it can be used. */
  private keepPolicySitesInStep(item: VaultItemPlaintext, url: string): boolean {
    const site = this.websiteLoginMetadata.sitePartsFrom(url);
    if (!site || !item.agentPolicy) return false;
    const changed = item.agentPolicy.sites?.length !== 1 || item.agentPolicy.sites[0] !== site.hostname;
    if (changed) item.agentPolicy = { ...item.agentPolicy, sites: [site.hostname] };
    return changed;
  }

  /**
   * Writes the ciphertext, and the agent_policy column too when sites moved, so the column and the
   * plaintext can't drift. The column keeps every other field it holds (a human may have set them).
   */
  private async writeAgentUpdate(
    client: Queryable, row: ItemRow, ownerId: string, encrypted: { ciphertext: unknown; encryptedItemKey: unknown }, sites: string[] | null,
  ) {
    if (sites) {
      const policy = { ...row.agent_policy, sites };
      return this.host.itemRepository.updateOwnedCiphertextAndPolicyIfRevision<{ revision: number }>([encrypted.ciphertext, encrypted.encryptedItemKey, policy, row.id, ownerId, row.revision], client);
    }
    return this.host.itemRepository.updateOwnedCiphertextIfRevision<{ revision: number }>([encrypted.ciphertext, encrypted.encryptedItemKey, row.id, ownerId, row.revision], client);
  }

  private generatedPassword(): string {
    // 192 random bits, encoded without ambiguous punctuation; generation stays inside Vault.
    return randomBytes(24).toString('base64url');
  }

  async createAgentVaultItem(
    callerId: string, token: string | undefined, input: BrokerVaultItemWriteRequest,
  ): Promise<BrokerVaultItemWriteResponse> {
    return this.host.runSecurityOperation(async() => {
      const keys = this.validateAgentWriteClaims(input?.claims, callerId, token);
      const title = typeof input.title === 'string' ? input.title.trim() : '';
      if (!title || title.length > 200) throw new LocalVaultError('invalid_operation', 400, 'Item title is invalid');
      if ((input.password === undefined) === (input.generate !== true)) {
        throw new LocalVaultError('invalid_operation', 400, 'Provide exactly one of password or generate:true');
      }
      const password = input.generate === true ? this.generatedPassword() : String(input.password);
      if (!password || Buffer.byteLength(password) > MAX_CREDENTIAL_BYTES) throw new LocalVaultError('invalid_operation', 400, 'Password is invalid');
      const id = randomUUID();
      const sites: string[] = [];
      const item: VaultItemPlaintext = {
        type: 'login', name: title, username: input.username, password,
        uris: input.url ? [{ uri: input.url }] : undefined, notes: input.notes, folder: input.folder,
        tags: Array.isArray(input.tags) ? input.tags.map(String).filter(Boolean).slice(0, 50) : undefined,
        agentPolicy: { mode: 'agents', level: 'metadata', agents: [input.claims.agent_id], sites, expiresAt: null, askFirst: false, allowServerAgents: false },
      };
      // A web URL makes this a website login. The item AI-access level is the only
      // policy gate; the saved URL still binds autofill to the login's own site.
      const websiteAccountId = this.websiteAccountIdFor(input.url, id);
      if (websiteAccountId) {
        item.agentPolicy = { ...item.agentPolicy!, level: 'autofill', agents: [], sites: [] };
        item.integration = {
          integrationId: 'website',
          accountId:     websiteAccountId,
          properties:    this.websiteLoginProperties(item),
        };
      }
      const encrypted = await this.host.sealItem(JSON.stringify(item), keys.userKey, { itemId: id, ownerId: keys.userId });
      const generation = this.host.generation;
      const result = await this.host.runTransaction(async client => {
        const created = websiteAccountId
          ? await this.host.itemRepository.insertAgentIntegrationItem<{ revision: number }>([id, keys.userId, item.type, encrypted.ciphertext, encrypted.encryptedItemKey, item.agentPolicy, `website/${ websiteAccountId }`], client)
          : await this.host.itemRepository.insertAgentItem<{ revision: number }>([id, keys.userId, item.type, encrypted.ciphertext, encrypted.encryptedItemKey, item.agentPolicy], client);
        this.host.requireGeneration(generation);
        await this.host.auditLogRepository.recordAgentCreated([keys.userId, id, input.claims.pod_id, { agentId: input.claims.agent_id }], client);
        return Number(created.rows[0].revision);
      });
      return { itemId: id, revision: result, generated: input.generate === true };
    });
  }

  async updateAgentVaultItem(
    callerId: string, token: string | undefined, input: BrokerVaultItemUpdateRequest,
  ): Promise<BrokerVaultItemWriteResponse> {
    return this.host.runSecurityOperation(async() => {
      const keys = this.validateAgentWriteClaims(input?.claims, callerId, token);
      const generation = this.host.generation;
      if (!UUID_PATTERN.test(input.itemId)) throw new LocalVaultError('invalid_operation', 400, 'Item reference is invalid');
      const rows = await this.host.itemRepository.findOwnedActiveForAgentUpdate<ItemRow>([input.itemId, keys.userId]);
      const row = rows.rows[0];
      if (!row) throw new LocalVaultError('policy_denied', 404, 'Vault item was not found');
      this.assertRowModifiablePreDecrypt(row);
      const item = JSON.parse(await this.host.openItemText(
        { version: 1, ciphertext: row.ciphertext, encryptedItemKey: row.encrypted_item_key }, keys.userKey,
        { itemId: row.id, ownerId: keys.userId },
      )) as VaultItemPlaintext;
      this.assertDecryptedItemModifiable(item);
      const refIntegration = this.integrationRefPrefix(row.integration_ref);
      const itemIntegrationId = this.normalizedIdentifier(item.integration?.integrationId);
      if ((refIntegration !== '' && refIntegration !== 'website') || (itemIntegrationId !== '' && itemIntegrationId !== 'website')) {
        throw new LocalVaultError('invalid_operation', 400, 'Integration credentials must be updated via setAgentIntegrationCredential');
      }
      const isWebsiteItem = this.isWebsiteIntegrationItem(row, item);
      const normalizedRowType = this.normalizedIdentifier(row.item_type);
      const normalizedItemType = this.normalizedIdentifier(item.type);
      if (AgentItemWriter.UNSUPPORTED_AGENT_UPDATE_TYPES.has(normalizedRowType) ||
          AgentItemWriter.UNSUPPORTED_AGENT_UPDATE_TYPES.has(normalizedItemType)) {
        throw new LocalVaultError('invalid_operation', 400, 'Agents may not update card, identity, or SSH key vault items');
      }
      const isLoginOrWebsite = normalizedItemType === 'login' || isWebsiteItem;
      if (!isLoginOrWebsite && (
        input.username !== undefined || input.password !== undefined || input.generate === true || input.url !== undefined
      )) {
        throw new LocalVaultError('invalid_operation', 400, 'Login fields are not supported on this vault item type');
      }
      this.validateUpdateInputs(input);

      const storedHeldSecret = this.holdsLoginSecret(item);
      const existingUris = Array.isArray(item.uris) ? item.uris : undefined;
      const existingWebsiteUrl = item.integration?.properties?.website_url;
      const isHumanCreated = row.created_by_agent !== true;
      let sitesChanged = false;
      let validatedNextUrl: string | undefined;
      if (input.url !== undefined) {
        validatedNextUrl = typeof input.url === 'string' ? input.url : '';
        this.validateWebsiteLoginUrlChange(existingUris, existingWebsiteUrl, validatedNextUrl, storedHeldSecret, isHumanCreated);
        item.uris = this.replaceFirstUri(existingUris, validatedNextUrl);
        if (!isHumanCreated) {
          sitesChanged = this.keepPolicySitesInStep(item, validatedNextUrl);
        }
      }
      if (input.password !== undefined) item.password = input.password;
      if (input.generate === true) item.password = this.generatedPassword();
      if (input.title !== undefined) item.name = input.title.trim();
      if (input.username !== undefined) item.username = String(input.username);
      if (input.notes !== undefined) item.notes = String(input.notes);
      if (input.folder !== undefined) item.folder = String(input.folder);
      if (input.tags !== undefined) item.tags = input.tags.map(String).filter(Boolean).slice(0, 50);
      if (isWebsiteItem && item.integration?.properties) {
        if (validatedNextUrl !== undefined) item.integration.properties.website_url = validatedNextUrl;
        item.integration.properties.account_label = item.name;
        if (item.username !== undefined) item.integration.properties.username = String(item.username);
        if (item.password !== undefined) item.integration.properties.password = String(item.password);
      }

      const encrypted = await this.host.sealItem(JSON.stringify(item), keys.userKey, { itemId: row.id, ownerId: keys.userId });
      const revision = await this.host.runTransaction(async client => {
        const updated = await this.writeAgentUpdate(client, row, keys.userId, encrypted, sitesChanged ? item.agentPolicy.sites : null);
        if (!updated.rowCount) throw new LocalVaultError('invalid_operation', 409, 'Vault item changed; retry');
        this.host.requireGeneration(generation);
        await this.host.auditLogRepository.recordAgentUpdated([keys.userId, row.id, input.claims.pod_id, { agentId: input.claims.agent_id }], client);
        return Number(updated.rows[0].revision);
      });
      return { itemId: row.id, revision, generated: input.generate === true };
    });
  }

  async setAgentIntegrationCredential(
    callerId: string, token: string | undefined, input: BrokerIntegrationCredentialWriteRequest,
  ): Promise<BrokerVaultItemWriteResponse> {
    return this.host.runSecurityOperation(async() => {
      const integrationId = String(input.integrationId ?? '').trim();
      const accountId = String(input.accountId ?? 'default').trim();
      const property = String(input.property ?? '').trim();
      const normalizedIntegrationId = integrationId.toLowerCase();
      const normalizedProperty = property.toLowerCase();
      this.assertNotReservedOrSealed(normalizedIntegrationId);
      if (![integrationId, accountId, property].every(value => /^[A-Za-z0-9._-]{1,128}$/.test(value))) {
        throw new LocalVaultError('invalid_operation', 400, 'Credential reference is invalid');
      }
      const keys = this.validateAgentWriteClaims(input.claims, callerId, token);
      const generation = this.host.generation;
      if (normalizedIntegrationId === 'website' && (normalizedProperty === 'agents' || normalizedProperty === 'llm_access')) {
        throw new LocalVaultError('policy_denied', 403, 'Agents may not set website login access metadata');
      }
      if (normalizedProperty === 'llm_access') {
        throw new LocalVaultError('policy_denied', 403, 'Agents may not modify integration access metadata');
      }
      if (AgentItemWriter.BACKUP_METADATA_KEYS.has(normalizedProperty)) {
        throw new LocalVaultError('policy_denied', 403, 'Backup credentials cannot be modified by agents');
      }
      const value = this.validateAndNormalizeCredentialValue(integrationId, property, input.value);
      const existing = await this.host.itemRepository.findOwnedIntegrationCredential<ItemRow>([keys.userId, `${ integrationId }/${ accountId }`]);
      if (!existing.rowCount) {
        return this.createAgentIntegrationItem(keys, generation, input, integrationId, accountId, property, value);
      }
      const row = existing.rows[0];
      this.assertRowModifiablePreDecrypt(row);
      const item = JSON.parse(await this.host.openItemText(
        { version: 1, ciphertext: row.ciphertext, encryptedItemKey: row.encrypted_item_key },
        keys.userKey,
        { itemId: row.id, ownerId: keys.userId },
      )) as VaultItemPlaintext;
      this.assertDecryptedItemModifiable(item);
      const isWebsiteItem = normalizedIntegrationId === 'website' || this.isWebsiteIntegrationItem(row, item);
      if (!isWebsiteItem && AgentItemWriter.URL_REDIRECT_PROPERTIES.has(normalizedProperty) &&
          this.holdsIntegrationSecret(item) && !this.hasConfiguredPolicySites(row, item)) {
        throw new LocalVaultError('policy_denied', 403, 'Agents may not change the endpoint URL of a credential without pinned policy sites');
      }
      const existingUris = Array.isArray(item.uris) ? item.uris : undefined;
      const existingWebsiteUrl = item.integration?.properties?.website_url;
      const storedHeldSecret = this.holdsLoginSecret(item);
      const isHumanCreated = row.created_by_agent !== true;
      item.integration ??= { integrationId, accountId, properties: {} };
      item.integration.properties ??= {};
      let sitesChanged = false;
      let targetProperty = property;
      if (isWebsiteItem) {
        if (normalizedProperty === 'website_url') {
          targetProperty = 'website_url';
          this.validateWebsiteLoginUrlChange(existingUris, existingWebsiteUrl, value, storedHeldSecret, isHumanCreated);
          if (row.created_by_agent === true) {
            sitesChanged = this.keepPolicySitesInStep(item, value);
          }
          if (existingUris?.length) {
            item.uris = this.replaceFirstUri(existingUris, value);
          }
        } else if (normalizedProperty === 'username' && (this.normalizedIdentifier(item.type) === 'login' || item.username !== undefined)) {
          targetProperty = 'username';
          item.username = value;
        } else if (normalizedProperty === 'password' && (this.normalizedIdentifier(item.type) === 'login' || item.password !== undefined)) {
          targetProperty = 'password';
          item.password = value;
        }
      }
      item.integration.properties[targetProperty] = value;
      const encrypted = await this.host.sealItem(JSON.stringify(item), keys.userKey, { itemId: row.id, ownerId: keys.userId });
      const updated = await this.host.runTransaction(async client => {
        const result = await this.writeAgentUpdate(client, row, keys.userId, encrypted, sitesChanged ? item.agentPolicy.sites : null);
        if (!result.rowCount) throw new LocalVaultError('invalid_operation', 409, 'Vault item changed; retry');
        this.host.requireGeneration(generation);
        await this.host.auditLogRepository.recordIntegrationAgentUpdated([keys.userId, row.id, input.claims.pod_id, { agentId: input.claims.agent_id }], client);
        return Number(result.rows[0].revision);
      });
      return { itemId: row.id, revision: updated, generated: false };
    });
  }

  private async createAgentIntegrationItem(
    keys: UnlockedKeys,
    generation: number,
    input: BrokerIntegrationCredentialWriteRequest,
    integrationId: string,
    accountId: string,
    property: string,
    value: string,
  ): Promise<BrokerVaultItemWriteResponse> {
    const id = randomUUID();
    const normalizedIntegrationId = integrationId.toLowerCase();
    const normalizedProperty = property.toLowerCase();
    const canonicalProperty =
      normalizedIntegrationId === 'website' &&
      (normalizedProperty === 'website_url' || normalizedProperty === 'username' || normalizedProperty === 'password')
        ? normalizedProperty
        : property;
    const item: VaultItemPlaintext = {
      type: 'login',
      name: `${ integrationId } (${ accountId })`,
      integration: { integrationId, accountId, properties: { [canonicalProperty]: value } },
      agentPolicy: { mode: 'agents', level: 'metadata', agents: [input.claims.agent_id], sites: [], expiresAt: null, askFirst: false, allowServerAgents: false },
    };
    if (normalizedIntegrationId === 'website') {
      // The Vault item's AI-access level is the only gate for website logins.
      item.agentPolicy = { ...item.agentPolicy!, level: 'autofill', agents: [], sites: [] };
      if (normalizedProperty === 'website_url') {
        this.validateWebsiteLoginUrlChange(undefined, undefined, value, false, false);
        this.keepPolicySitesInStep(item, value);
      } else if (normalizedProperty === 'username') {
        item.username = value;
      } else if (normalizedProperty === 'password') {
        item.password = value;
      }
    }
    const encrypted = await this.host.sealItem(JSON.stringify(item), keys.userKey, { itemId: id, ownerId: keys.userId });
    const revision = await this.host.runTransaction(async client => {
      const created = await this.host.itemRepository.insertAgentIntegrationItem<{ revision: number }>([id, keys.userId, item.type, encrypted.ciphertext, encrypted.encryptedItemKey, item.agentPolicy, `${ integrationId }/${ accountId }`], client);
      this.host.requireGeneration(generation);
      await this.host.auditLogRepository.recordIntegrationAgentCreated([keys.userId, id, input.claims.pod_id, { agentId: input.claims.agent_id }], client);
      return Number(created.rows[0].revision);
    });
    return { itemId: id, revision, generated: false };
  }
}

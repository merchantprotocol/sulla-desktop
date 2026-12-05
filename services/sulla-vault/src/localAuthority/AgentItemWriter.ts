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
import { BROKER_IDENTIFIER_PATTERN, MAX_CREDENTIAL_BYTES, UUID_PATTERN } from './LocalAuthorityLimits.js';
import type { ItemRow, UnlockedKeys } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

/**
 * Broker-side writes by agents: create/update logins and integration credentials an agent owns,
 * bound to the signed caller claims and recorded in the agent audit trail.
 * Moved verbatim from LocalVaultAuthority (E9); vault state lives on the host.
 */
export class AgentItemWriter {
  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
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

  /** Use the returned item UUID as its website account reference; non-website items stay plain. */
  private websiteAccountIdFor(url: string | undefined, itemId: string): string | null {
    const site = this.websiteLoginMetadata.sitePartsFrom(url);
    if (!site) return null;
    return itemId;
  }

  /**
   * The fill path reads integration properties first, so the login fields live there as well.
   * llm_access is written explicitly so the grant the Desktop gate reads is the one the item's
   * agentPolicy shows, and a human change to that policy can revoke it (AgentWebsiteLoginPolicySync).
   */
  private websiteLoginProperties(item: VaultItemPlaintext, creatorAgentId: string): Record<string, string> {
    const properties: Record<string, string> = {
      website_url:   String(item.uris?.[0]?.uri ?? ''),
      account_label: item.name,
      ...this.creatorOnlyAccess(creatorAgentId),
    };
    if (item.username) properties.username = String(item.username);
    if (item.password) properties.password = String(item.password);
    return properties;
  }

  /**
   * Every agent-created website login, whichever tool built it, starts usable by its creator only:
   * the Desktop gate reads a missing agents list as every agent and a missing llm_access as autofill.
   */
  private creatorOnlyAccess(creatorAgentId: string): Record<'agents' | 'llm_access', string> {
    return { agents: JSON.stringify([creatorAgentId]), llm_access: 'autofill' };
  }

  /** A username or password on the login, in its fields or its website properties. */
  private holdsLoginSecret(item: VaultItemPlaintext): boolean {
    const properties = item.integration?.properties ?? {};
    return [item.username, item.password, properties.username, properties.password]
      .some(value => typeof value === 'string' && value.length > 0);
  }

  /**
   * Keeps an agent-created website login's integration fields equal to its edited login fields.
   * Returns true when agentPolicy.sites changed, so the caller also writes the policy column.
   */
  private syncWebsiteLoginProperties(item: VaultItemPlaintext, storedHeldSecret: boolean): boolean {
    const properties = item.integration?.integrationId === 'website' ? item.integration.properties : undefined;
    if (!properties) return false;
    const url = item.uris?.[0]?.uri;
    let sitesChanged = false;
    if (url !== undefined) {
      this.requireSameWebsiteSite(properties.website_url, url, storedHeldSecret);
      properties.website_url = url;
      sitesChanged = this.keepPolicySitesInStep(item, url);
    }
    properties.account_label = item.name;
    if (item.username !== undefined) properties.username = String(item.username);
    if (item.password !== undefined) properties.password = String(item.password);
    return sitesChanged;
  }

  /**
   * An agent may change the path of its website login but never move it to another host or port:
   * the fill path would then put the stored password (vault-generated, or one the human later
   * saved on this login) on a page the agent chose. The first http(s) address is free to set only
   * while the login holds no username or password; after that the host is locked.
   */
  private requireSameWebsiteSite(currentUrl: unknown, nextUrl: unknown, holdsSecret: boolean): void {
    if (!this.websiteLoginMetadata.sitePartsFrom(nextUrl)) throw new LocalVaultError('invalid_operation', 400, 'Website login URL must be http or https');
    if (currentUrl === undefined || currentUrl === null || currentUrl === '') {
      if (holdsSecret) throw new LocalVaultError('policy_denied', 403, 'Set website_url before the username or password; a website login that holds a secret keeps its host');
      return;
    }
    if (!this.websiteLoginMetadata.matchesSite(currentUrl, nextUrl)) {
      throw new LocalVaultError('policy_denied', 403, 'Agents may not move a website login to another host or port; the human can change it in the vault');
    }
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
      const sites = input.url ? [new URL(input.url).hostname] : [];
      const item: VaultItemPlaintext = {
        type: 'login', name: title, username: input.username, password,
        uris: input.url ? [{ uri: input.url }] : undefined, notes: input.notes, folder: input.folder,
        tags: Array.isArray(input.tags) ? input.tags.map(String).filter(Boolean).slice(0, 50) : undefined,
        agentPolicy: { mode: 'agents', level: 'metadata', agents: [input.claims.agent_id], sites, expiresAt: null, askFirst: false, allowServerAgents: false },
      };
      // A web URL makes this a website login, the same shape vault/set_credential website writes, so
      // vault/list and vault/autofill can use it. Only the creating agent is on its allow-list, and
      // the policy says so: autofill for the creator on this host.
      const websiteAccountId = this.websiteAccountIdFor(input.url, id);
      if (websiteAccountId) {
        item.agentPolicy = { ...item.agentPolicy!, level: 'autofill' };
        item.integration = {
          integrationId: 'website',
          accountId:     websiteAccountId,
          properties:    this.websiteLoginProperties(item, input.claims.agent_id),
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
      if (!UUID_PATTERN.test(input.itemId)) throw new LocalVaultError('invalid_operation', 400, 'Item reference is invalid');
      const owned = await this.host.auditLogRepository.wasCreatedByAgentForUpdate([input.itemId, input.claims.agent_id]);
      if (!owned.rowCount) throw new LocalVaultError('policy_denied', 403, 'Agents may update only vault items they created');
      const rows = await this.host.itemRepository.findOwnedActiveForAgentUpdate<ItemRow>([input.itemId, keys.userId]);
      const row = rows.rows[0];
      if (!row) throw new LocalVaultError('policy_denied', 404, 'Vault item was not found');
      const item = JSON.parse(await this.host.openItemText(
        { version: 1, ciphertext: row.ciphertext, encryptedItemKey: row.encrypted_item_key }, keys.userKey,
        { itemId: row.id, ownerId: keys.userId },
      )) as VaultItemPlaintext;
      const storedHeldSecret = this.holdsLoginSecret(item);
      if (input.password !== undefined && input.generate === true) throw new LocalVaultError('invalid_operation', 400, 'Provide password or generate:true, not both');
      if (input.password !== undefined) item.password = String(input.password);
      if (input.generate === true) item.password = this.generatedPassword();
      if (input.title !== undefined) item.name = String(input.title).trim();
      if (input.username !== undefined) item.username = String(input.username);
      if (input.url !== undefined) item.uris = [{ uri: String(input.url) }];
      if (input.notes !== undefined) item.notes = String(input.notes);
      if (input.folder !== undefined) item.folder = String(input.folder);
      if (input.tags !== undefined) item.tags = input.tags.map(String).filter(Boolean).slice(0, 50);
      const sitesChanged = this.syncWebsiteLoginProperties(item, storedHeldSecret);
      const encrypted = await this.host.sealItem(JSON.stringify(item), keys.userKey, { itemId: row.id, ownerId: keys.userId });
      const generation = this.host.generation;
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
      if (integrationId === 'clerk') throw new LocalVaultError('policy_denied', 403, 'Clerk credentials can only be changed in Desktop Integrations.');
      if (![integrationId, accountId, property].every(value => /^[A-Za-z0-9._-]{1,128}$/.test(value))) {
        throw new LocalVaultError('invalid_operation', 400, 'Credential reference is invalid');
      }
      const keys = this.validateAgentWriteClaims(input.claims, callerId, token);
      const humanItemId = this.websiteLoginMetadata.humanItemIdFromAccountId(accountId);
      if (integrationId === 'website' && (property === 'agents' || property === 'llm_access')) {
        throw new LocalVaultError('policy_denied', 403, 'Agents may not set website login access metadata');
      }
      const existing = await this.host.itemRepository.findOwnedIntegrationCredential<ItemRow>([keys.userId, `${ integrationId }/${ accountId }`]);
      if (!existing.rowCount) {
        if (integrationId === 'website' && humanItemId &&
            (await this.host.itemRepository.findOwnedHumanWebsiteLogin([humanItemId, keys.userId])).rowCount) {
          throw new LocalVaultError('policy_denied', 403, 'This website account ID is reserved for a human Login item.');
        }
        const result = await this.createAgentIntegrationItem(keys, input, integrationId, accountId, property);
        return result;
      }
      const row = existing.rows[0];
      const owned = await this.host.auditLogRepository.wasCreatedByAgentForIntegration([row.id, input.claims.agent_id]);
      if (!owned.rowCount) throw new LocalVaultError('policy_denied', 403, 'Agents may update only credentials they created');
      const item = JSON.parse(await this.host.openItemText({ version: 1, ciphertext: row.ciphertext, encryptedItemKey: row.encrypted_item_key }, keys.userKey, { itemId: row.id, ownerId: keys.userId })) as VaultItemPlaintext;
      item.integration ??= { integrationId, accountId, properties: {} };
      let sitesChanged = false;
      if (integrationId === 'website' && property === 'website_url') {
        this.requireSameWebsiteSite(item.integration.properties.website_url, String(input.value), this.holdsLoginSecret(item));
        sitesChanged = this.keepPolicySitesInStep(item, String(input.value));
        if (item.uris?.length) item.uris = [{ ...item.uris[0], uri: String(input.value) }, ...item.uris.slice(1)];
      }
      item.integration.properties[property] = String(input.value);
      const encrypted = await this.host.sealItem(JSON.stringify(item), keys.userKey, { itemId: row.id, ownerId: keys.userId });
      const updated = await this.host.runTransaction(async client => {
        const result = sitesChanged
          ? await this.writeAgentUpdate(client, row, keys.userId, encrypted, item.agentPolicy.sites)
          : await this.host.itemRepository.updateCiphertextIfRevision<{ revision: number }>([encrypted.ciphertext, encrypted.encryptedItemKey, row.id, row.revision], client);
        if (!result.rowCount) throw new LocalVaultError('invalid_operation', 409, 'Vault item changed; retry');
        await this.host.auditLogRepository.recordIntegrationAgentUpdated([keys.userId, row.id, input.claims.pod_id, { agentId: input.claims.agent_id }], client);
        return Number(result.rows[0].revision);
      });
      return { itemId: row.id, revision: updated, generated: false };
    });
  }

  private async createAgentIntegrationItem(keys: UnlockedKeys, input: BrokerIntegrationCredentialWriteRequest, integrationId: string, accountId: string, property: string): Promise<BrokerVaultItemWriteResponse> {
    const id = randomUUID();
    const item: VaultItemPlaintext = { type: 'login', name: `${ integrationId } (${ accountId })`, integration: { integrationId, accountId, properties: { [property]: String(input.value) } }, agentPolicy: { mode: 'agents', level: 'metadata', agents: [input.claims.agent_id], sites: [], expiresAt: null, askFirst: false, allowServerAgents: false } };
    if (integrationId === 'website') {
      // Same access as a login saved with vault/create_password: the creator only, autofill.
      Object.assign(item.integration!.properties, this.creatorOnlyAccess(input.claims.agent_id));
      item.agentPolicy = { ...item.agentPolicy!, level: 'autofill' };
      if (property === 'website_url') {
        this.requireSameWebsiteSite(undefined, String(input.value), false);
        this.keepPolicySitesInStep(item, String(input.value));
      }
    }
    const encrypted = await this.host.sealItem(JSON.stringify(item), keys.userKey, { itemId: id, ownerId: keys.userId });
    const revision = await this.host.runTransaction(async client => {
      const created = await this.host.itemRepository.insertAgentIntegrationItem<{ revision: number }>([id, keys.userId, item.type, encrypted.ciphertext, encrypted.encryptedItemKey, item.agentPolicy, `${ integrationId }/${ accountId }`], client);
      await this.host.auditLogRepository.recordIntegrationAgentCreated([keys.userId, id, input.claims.pod_id, { agentId: input.claims.agent_id }], client);
      return Number(created.rows[0].revision);
    });
    return { itemId: id, revision, generated: false };
  }
}

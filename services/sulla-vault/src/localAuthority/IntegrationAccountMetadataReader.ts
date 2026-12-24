// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentPolicy, VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerIntegrationMetadataResponse, BrokerIntegrationPresenceResponse } from '../contracts.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { BROKER_IDENTIFIER_PATTERN, CREDENTIAL_PROPERTY_PATTERN } from './LocalAuthorityLimits.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { AgentPolicyGate } from './AgentPolicyGate.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { HumanWebsiteLoginAccountProjector } from './HumanWebsiteLoginAccountProjector.js';
import { HumanWebsiteLoginPolicy } from './HumanWebsiteLoginPolicy.js';
import { HumanWebsiteLoginResolver } from './HumanWebsiteLoginResolver.js';
import { SealedIntegrationPolicy } from './SealedIntegrationPolicy.js';
import { TwilioAccountMetadata } from './TwilioAccountMetadata.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

/** Reads and projects integration metadata after the account service has authenticated the caller. */
export class IntegrationAccountMetadataReader {
  private static readonly FORBIDDEN_PROPERTY_NAMES: ReadonlySet<string> = new Set([
    '__proto__', 'constructor', 'prototype',
  ]);

  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly humanWebsiteLoginProjector: HumanWebsiteLoginAccountProjector = new HumanWebsiteLoginAccountProjector(websiteLoginMetadata),
    private readonly humanWebsiteLoginResolver: HumanWebsiteLoginResolver = new HumanWebsiteLoginResolver(websiteLoginMetadata),
    private readonly itemAccessLevel: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
    private readonly twilioMetadata: TwilioAccountMetadata = new TwilioAccountMetadata(),
    private readonly agentPolicyGate: AgentPolicyGate = AgentPolicyGate.shared(),
    private readonly sealedPolicy: SealedIntegrationPolicy = new SealedIntegrationPolicy(),
  ) {}

  async read(
    integrationId: string, accountFilter?: string, requestingAgentId?: string, onServer = false,
  ): Promise<BrokerIntegrationMetadataResponse> {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(integrationId)) {
      throw new LocalVaultError('invalid_operation', 400, 'Integration identifier is invalid');
    }
    const keys = this.host.requireKeys();
    const generation = this.host.generation;
    // Human handles may be disambiguated from an integration account with the same base ID.
    // Read the website projection before filtering so the same stable handle is used for lookup.
    const queryAccountFilter = integrationId === 'website' && accountFilter && this.websiteLoginMetadata.isHumanItemAccountId(accountFilter)
      ? null
      : accountFilter ?? null;
    const result = await this.host.itemRepository.listIntegrationMetadata<ItemRow & { integration_ref: string | null; item_type?: string }>([
      keys.userId, integrationId, queryAccountFilter,
    ]);
    this.host.requireGeneration(generation);
    const active = await this.host.localStore.findActiveAccount<{ active_account_id: string | null }>(keys.userId, integrationId);
    this.host.requireGeneration(generation);
    // Human Login items have no integration_ref, so their generated handles are also
    // considered when resolving a configured active account.
    const availableIds = result.rows
      .filter(item => typeof item.integration_ref === 'string')
      .map(item => item.integration_ref!.slice(integrationId.length + 1));
    const occupiedAccountIds = new Set(availableIds);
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
    const fallbackIds = decrypted
      .filter(({ item }) => typeof item.integration_ref === 'string')
      .map(({ item }) => item.integration_ref!.slice(integrationId.length + 1));
    const humanHandles = new Map<string, string>();
    for (const { item } of decrypted) {
      const humanOwnedWebsite = integrationId === 'website' && item.collection_id === null && item.created_by_agent !== true;
      if (!humanOwnedWebsite || item.integration_ref !== null || item.item_type !== 'login') continue;
      const accountId = this.websiteLoginMetadata.uniqueAccountIdForHumanItem(item.id, occupiedAccountIds);
      if (accountId) humanHandles.set(item.id, accountId);
    }
    const selectableIds = new Set([...availableIds, ...humanHandles.values()]);
    const activeAccountId = configuredActive && selectableIds.has(configuredActive) ? configuredActive : fallbackIds[0];
    const accountEntries = await Promise.all(decrypted.map(async({ item, plaintext }) => {
      const humanOwnedWebsite = integrationId === 'website' && item.collection_id === null && item.created_by_agent !== true;
      if (humanOwnedWebsite && item.integration_ref === null && item.item_type === 'login') {
        const accountId = humanHandles.get(item.id);
        if (!accountId) return null;
        return this.projectHumanLogin(item, plaintext, requestingAgentId ?? '', activeAccountId, accountId);
      }
      const accountId = typeof item.integration_ref === 'string' ? item.integration_ref.slice(integrationId.length + 1) : null;
      if (!accountId) return null;
      if (!item.integration_ref) return null;
      // The console writes integration-backed logins as apiKey. The website link
      // and creator provenance, not the display type, select the human policy.
      if (humanOwnedWebsite && item.integration_ref.startsWith('website/')) {
        return this.projectHumanLogin(item, plaintext, requestingAgentId ?? '', activeAccountId);
      }
      if (integrationId === 'twilio') {
        return this.twilioMetadata.projectAccount({
          item,
          plaintext,
          accountId,
          activeAccountId,
          requestingAgentId,
          onServer,
        });
      }
      const sourceProperties = plaintext.integration?.properties ?? {};
      const accessLevel = this.accessLevelForItem(item, plaintext);
      const properties = BrokerCredentialFields.safeIntegrationMetadata(
        sourceProperties, integrationId, accessLevel === 'full',
      );
      properties.llm_access = accessLevel;
      if (accessLevel === 'full') Object.assign(properties, this.fullCredentialProperties(plaintext));
      const websiteTitle = typeof sourceProperties.account_label === 'string' && sourceProperties.account_label
        ? sourceProperties.account_label
        : typeof plaintext.name === 'string' && plaintext.name ? plaintext.name : accountId;
      if (integrationId === 'website') properties.account_label = websiteTitle;
      const explicitStatus = properties.connection_status?.toLowerCase();
      const hasCredential = Object.entries(sourceProperties)
        .some(([name, value]) => CREDENTIAL_PROPERTY_PATTERN.test(name) && typeof value === 'string' && value.length > 0);
      const credentialRequired = Object.keys(sourceProperties).some(name => CREDENTIAL_PROPERTY_PATTERN.test(name));
      return {
        accountId,
        label: integrationId === 'website'
          ? websiteTitle
          : properties.account_label || accountId,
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
    const projectedAccounts = accountEntries.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    const accounts = accountFilter
      ? projectedAccounts.filter(account => account.accountId === accountFilter)
      : projectedAccounts;
    this.host.requireGeneration(generation);
    if (integrationId === 'twilio' && requestingAgentId !== undefined) {
      const visibleActive = this.twilioMetadata.resolveAgentActiveAccountId(configuredActive, accounts);
      return {
        integrationId,
        activeAccountId: visibleActive,
        accounts: accounts.map(account => ({ ...account, active: account.accountId === visibleActive })),
      };
    }
    // The active account is returned only when it is in the current projection.
    const visibleActive = typeof activeAccountId === 'string' && accounts.some(account => account.accountId === activeAccountId)
      ? activeAccountId
      : undefined;
    return { integrationId, activeAccountId: visibleActive, accounts: visibleActive ? accounts : accounts.map(account => ({ ...account, active: false })) };
  }

  /**
   * Uncached exact-account presence read. Enforces pre-decrypt sealed/row guards, AEAD-authenticated
   * `plaintext.agentPolicy` (plus strictest-wins with `item.agent_policy`), uniform anti-oracle
   * empty responses, and strictly boolean prototype-safe property projection.
   */
  async readPresence(
    integrationId: string,
    accountId: string,
    agentId: string,
    excludedPropertyNames: readonly string[] = [],
    onServer = false,
  ): Promise<BrokerIntegrationPresenceResponse> {
    const canonicalIntegrationId = this.sealedPolicy.canonicalizeIntegrationId(integrationId);
    const validatedAccountId = this.sealedPolicy.validateAccountId(accountId);
    if (typeof agentId !== 'string' || !BROKER_IDENTIFIER_PATTERN.test(agentId) ||
        !Array.isArray(excludedPropertyNames) || excludedPropertyNames.length > 512 ||
        excludedPropertyNames.some(name => typeof name !== 'string' || !SealedIntegrationPolicy.IDENTIFIER_PATTERN.test(name))) {
      throw new LocalVaultError('invalid_operation', 400, 'Integration presence reference is invalid.');
    }
    this.sealedPolicy.assertIntegrationAllowedForPresence(canonicalIntegrationId);

    const keys = this.host.requireKeys();
    const generation = this.host.generation;
    const integrationRef = `${ canonicalIntegrationId }/${ validatedAccountId }`;
    // Uncached exact-account lookup: intentionally bypasses CredentialReadCache (#3878).
    const result = await this.host.itemRepository.listIntegrationMetadata<ItemRow & { integration_ref: string | null }>([
      keys.userId, canonicalIntegrationId, validatedAccountId,
    ]);
    this.host.requireGeneration(generation);

    const excluded = new Set(excludedPropertyNames);
    const properties: Record<string, boolean> = Object.create(null) as Record<string, boolean>;
    let authorized = false;

    for (const item of result.rows) {
      if (!this.sealedPolicy.isRowAllowedPreDecrypt(item, integrationRef)) continue;
      const plaintext = JSON.parse(await this.host.openItemText(
        { version: 1, ciphertext: item.ciphertext, encryptedItemKey: item.encrypted_item_key },
        keys.userKey,
        { itemId: item.id, ownerId: keys.userId },
      )) as VaultItemPlaintext;
      this.host.requireGeneration(generation);
      if (!this.sealedPolicy.isDecryptedItemAllowed(plaintext, canonicalIntegrationId, validatedAccountId)) continue;

      // Require AEAD-authenticated plaintext.agentPolicy to be present and allow 'metadata'.
      // Never allow unencrypted DB column item.agent_policy alone to authorize presence.
      const authenticatedPolicy = plaintext.agentPolicy;
      if (!authenticatedPolicy || typeof authenticatedPolicy !== 'object' ||
          !this.allowsPresencePolicy(canonicalIntegrationId, authenticatedPolicy, agentId, onServer === true)) {
        continue;
      }
      // When DB column item.agent_policy is also present, require BOTH to allow (strictest wins).
      if (item.agent_policy !== undefined && item.agent_policy !== null &&
          !this.allowsPresencePolicy(canonicalIntegrationId, item.agent_policy, agentId, onServer === true)) {
        continue;
      }

      authorized = true;
      const source = plaintext.integration?.properties;
      if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
      for (const [name, value] of Object.entries(source)) {
        if (IntegrationAccountMetadataReader.FORBIDDEN_PROPERTY_NAMES.has(name) ||
            !SealedIntegrationPolicy.IDENTIFIER_PATTERN.test(name) ||
            excluded.has(name)) {
          continue;
        }
        const present = typeof value === 'string' && value.length > 0;
        properties[name] = properties[name] === true || present;
      }
    }

    this.host.requireGeneration(generation);
    return {
      integrationId: canonicalIntegrationId,
      accounts: authorized
        ? [{ accountId: validatedAccountId, properties: Object.fromEntries(Object.entries(properties)) }]
        : [],
    };
  }

  private allowsPresencePolicy(
    integrationId: string,
    policy: AgentPolicy,
    agentId: string,
    onServer: boolean,
  ): boolean {
    if (integrationId === 'twilio') {
      return this.twilioMetadata.canAgentReadMetadata(policy, agentId, onServer);
    }
    if (policy.sites !== undefined && !Array.isArray(policy.sites)) {
      return false;
    }
    // AgentPolicyGate.wellFormed requires Array.isArray(policy.sites), and sites: [] means unrestricted.
    // Evaluate on a non-mutating shallow clone so stored/cached policy objects are never mutated in place.
    const clonedPolicy: AgentPolicy = { ...policy, sites: [] };
    return this.agentPolicyGate.allows(clonedPolicy, {
      agentId,
      level: 'metadata',
      onServer,
    }).allowed;
  }

  private projectHumanLogin(item: ItemRow, plaintext: VaultItemPlaintext, agentId: string, activeAccountId?: string, accountIdOverride?: string) {
    // One malformed row is skipped; it never fails the whole listing (N09).
    try {
      const listing = this.humanWebsiteLoginResolver.forListing(item, plaintext, agentId);
      return listing ? this.humanWebsiteLoginProjector.project(item, listing, activeAccountId, accountIdOverride) : null;
    } catch {
      return null;
    }
  }

  /** Resolves both base and collision-safe projected human account handles. */
  humanItemIdFromAccountId(accountId: string): string | null {
    return this.websiteLoginMetadata.humanItemIdFromAccountId(accountId);
  }

  private accessLevelForItem(item: ItemRow, plaintext: VaultItemPlaintext): 'metadata' | 'autofill' | 'full' {
    const itemSetting = plaintext.agentPolicy ?? item.agent_policy;
    if (itemSetting !== undefined) return this.itemAccessLevel.parse(itemSetting).level;
    return this.itemAccessLevel.parse(plaintext.integration?.properties?.llm_access).level;
  }

  private fullCredentialProperties(item: VaultItemPlaintext): Record<string, string> {
    const properties: Record<string, string> = {};
    const source = item.integration?.properties ?? {};
    for (const [name, value] of Object.entries(source)) {
      if (CREDENTIAL_PROPERTY_PATTERN.test(name) && typeof value === 'string') properties[name] = value;
    }
    const username = BrokerCredentialFields.credentialField(item, 'username');
    const password = BrokerCredentialFields.credentialField(item, 'password');
    if (typeof username === 'string') properties.username = username;
    if (typeof password === 'string') properties.password = password;
    return properties;
  }
}

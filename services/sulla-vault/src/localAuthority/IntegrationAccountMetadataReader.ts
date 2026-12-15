// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { agentPolicyFromLegacyLlmAccess, type VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerIntegrationMetadataResponse } from '../contracts.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { CREDENTIAL_PROPERTY_PATTERN } from './LocalAuthorityLimits.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { HumanWebsiteLoginAccountProjector } from './HumanWebsiteLoginAccountProjector.js';
import { HumanWebsiteLoginResolver } from './HumanWebsiteLoginResolver.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

/** Reads and projects integration metadata after the account service has authenticated the caller. */
export class IntegrationAccountMetadataReader {
  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly humanWebsiteLoginProjector: HumanWebsiteLoginAccountProjector = new HumanWebsiteLoginAccountProjector(websiteLoginMetadata),
    private readonly humanWebsiteLoginResolver: HumanWebsiteLoginResolver = new HumanWebsiteLoginResolver(websiteLoginMetadata),
  ) {}

  async read(
    integrationId: string, accountFilter?: string, requestingAgentId?: string,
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
      const sourceProperties = plaintext.integration?.properties ?? {};
      const accessLevel = this.accessLevelForItem(item, plaintext);
      // Display metadata never carries credential plaintext. Authorized reads use the
      // separate agent-credentials broker route, which re-checks the persisted policy.
      const properties = BrokerCredentialFields.safeIntegrationMetadata(sourceProperties, integrationId);
      properties.llm_access = accessLevel;
      const credentialProperties = this.credentialProperties(plaintext, sourceProperties);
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
        credentialProperties,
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
    // The active account is returned only when it is in the current projection.
    const visibleActive = typeof activeAccountId === 'string' && accounts.some(account => account.accountId === activeAccountId)
      ? activeAccountId
      : undefined;
    return { integrationId, activeAccountId: visibleActive, accounts: visibleActive ? accounts : accounts.map(account => ({ ...account, active: false })) };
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

  private accessLevelForItem(item: ItemRow, plaintext: VaultItemPlaintext): 'none' | 'metadata' | 'autofill' | 'full' {
    const itemSetting = item.agent_policy ?? plaintext.agentPolicy;
    const policy = itemSetting ?? agentPolicyFromLegacyLlmAccess(plaintext.integration?.properties?.llm_access);
    if (!policy || policy.mode !== 'agents' || !['metadata', 'autofill', 'full'].includes(policy.level)) return 'none';
    return policy.level;
  }

  private credentialProperties(item: VaultItemPlaintext, source: Record<string, unknown>): string[] {
    const properties = new Set(Object.entries(source)
      .filter(([name, value]) => CREDENTIAL_PROPERTY_PATTERN.test(name) && typeof value === 'string' && value.length > 0)
      .map(([name]) => name));
    for (const field of ['username', 'password'] as const) {
      const value = BrokerCredentialFields.credentialField(item, field);
      if (typeof value === 'string' && value.length > 0) properties.add(field);
    }
    return [...properties].sort();
  }
}

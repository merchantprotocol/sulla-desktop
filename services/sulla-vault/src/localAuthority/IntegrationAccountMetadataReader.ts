// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerClaims, BrokerIntegrationMetadataResponse } from '../contracts.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { CREDENTIAL_PROPERTY_PATTERN } from './LocalAuthorityLimits.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { HumanWebsiteLoginAccountProjector } from './HumanWebsiteLoginAccountProjector.js';
import { HumanWebsiteLoginPolicy } from './HumanWebsiteLoginPolicy.js';
import { HumanWebsiteLoginResolver } from './HumanWebsiteLoginResolver.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

/** Reads and projects integration metadata after the account service has authenticated the caller. */
export class IntegrationAccountMetadataReader {
  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly humanWebsiteLoginProjector: HumanWebsiteLoginAccountProjector = new HumanWebsiteLoginAccountProjector(websiteLoginMetadata),
    private readonly humanWebsiteLoginResolver: HumanWebsiteLoginResolver = new HumanWebsiteLoginResolver(websiteLoginMetadata),
    private readonly itemAccessLevel: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
  ) {}

  async read(
    integrationId: string, accountFilter?: string, requestingAgentId?: string, credentialScope?: BrokerClaims['credential_scope'],
  ): Promise<BrokerIntegrationMetadataResponse> {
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
    const fallbackIds = decrypted
      .filter(({ item }) => typeof item.integration_ref === 'string' &&
        !(integrationId === 'website' && this.websiteLoginMetadata.isHumanItemAccountId(item.integration_ref.slice(integrationId.length + 1))))
      .map(({ item }) => item.integration_ref!.slice(integrationId.length + 1));
    const activeAccountId = configuredActive && availableIds.includes(configuredActive) &&
      !(integrationId === 'website' && this.websiteLoginMetadata.isHumanItemAccountId(configuredActive))
      ? configuredActive
      : fallbackIds[0];
    const accountEntries = await Promise.all(decrypted.map(async({ item, plaintext }) => {
      const humanOwnedWebsite = integrationId === 'website' && item.collection_id === null && item.created_by_agent !== true;
      if (humanOwnedWebsite && item.integration_ref === null && item.item_type === 'login') {
        const accountId = this.websiteLoginMetadata.accountIdForHumanItem(item.id);
        if (!accountId || availableIds.includes(accountId)) return null;
        return this.projectHumanLogin(item, plaintext, requestingAgentId ?? '', activeAccountId);
      }
      const accountId = typeof item.integration_ref === 'string' ? item.integration_ref.slice(integrationId.length + 1) : null;
      if (!accountId) return null;
      if (integrationId === 'website' && this.websiteLoginMetadata.isHumanItemAccountId(accountId)) return null;
      if (!item.integration_ref) return null;
      // The console writes integration-backed logins as apiKey. The website link
      // and creator provenance, not the display type, select the human policy.
      if (humanOwnedWebsite && item.integration_ref.startsWith('website/')) {
        return this.projectHumanLogin(item, plaintext, requestingAgentId ?? '', activeAccountId);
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
      const accessLevel = this.accessLevelForItem(item, plaintext);
      const properties = BrokerCredentialFields.safeIntegrationMetadata(
        sourceProperties, integrationId, accessLevel === 'full',
      );
      properties.llm_access = accessLevel;
      if (accessLevel === 'full') Object.assign(properties, this.fullCredentialProperties(plaintext));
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

  private projectHumanLogin(item: ItemRow, plaintext: VaultItemPlaintext, agentId: string, activeAccountId?: string) {
    // One malformed row is skipped; it never fails the whole listing (N09).
    try {
      const listing = this.humanWebsiteLoginResolver.forListing(item, plaintext, agentId);
      return listing ? this.humanWebsiteLoginProjector.project(item, listing, activeAccountId) : null;
    } catch {
      return null;
    }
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

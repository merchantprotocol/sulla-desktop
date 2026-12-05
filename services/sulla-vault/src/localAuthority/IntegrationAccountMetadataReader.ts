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
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

/** Reads and projects integration metadata after the account service has authenticated the caller. */
export class IntegrationAccountMetadataReader {
  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly humanWebsiteLoginProjector: HumanWebsiteLoginAccountProjector = new HumanWebsiteLoginAccountProjector(websiteLoginMetadata),
    private readonly humanWebsiteLoginPolicy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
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
}

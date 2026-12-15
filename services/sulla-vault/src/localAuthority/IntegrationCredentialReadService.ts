// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { agentPolicyFromLegacyLlmAccess, type AgentPolicy, type VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerAgentIntegrationCredentialReadResponse, BrokerClaims } from '../contracts.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { AgentPolicyGate } from './AgentPolicyGate.js';
import { BROKER_IDENTIFIER_PATTERN, CREDENTIAL_PROPERTY_PATTERN, MAX_CREDENTIAL_BYTES, UUID_PATTERN } from './LocalAuthorityLimits.js';
import { HumanWebsiteLoginResolver } from './HumanWebsiteLoginResolver.js';
import { IntegrationAccountMetadataReader } from './IntegrationAccountMetadataReader.js';

/** Reads credential fields only after caller scope and the persisted Vault policy both allow it. */
export class IntegrationCredentialReadService {
  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly metadataReader: IntegrationAccountMetadataReader,
    private readonly websiteLoginResolver: HumanWebsiteLoginResolver = new HumanWebsiteLoginResolver(),
  ) {}

  async readForAgent(
    callerId: string,
    token: string | undefined,
    claims: BrokerClaims | undefined,
    integrationId: string,
    accountId: string,
  ): Promise<BrokerAgentIntegrationCredentialReadResponse> {
    this.host.requireBrokerIdentity(callerId, token);
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(integrationId) || !/^[A-Za-z0-9._-]{1,128}$/.test(accountId)) {
      throw new LocalVaultError('invalid_operation', 400, 'Agent credential reference is invalid.');
    }
    if (!claims || !UUID_PATTERN.test(claims.sub) || !BROKER_IDENTIFIER_PATTERN.test(claims.agent_id) || !BROKER_IDENTIFIER_PATTERN.test(claims.pod_id)) {
      throw new LocalVaultError('invalid_caller_identity', 400, 'Broker caller identity is invalid');
    }
    const scope = claims.credential_scope;
    if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
        scope.integration_id !== integrationId || scope.account_id !== accountId ||
        Object.keys(scope).some(key => key !== 'integration_id' && key !== 'account_id')) {
      throw new LocalVaultError('policy_denied', 403, 'Credential scope does not match this integration account');
    }

    const keys = this.host.requireKeys();
    if (claims.sub !== keys.userId) throw new LocalVaultError('invalid_caller_identity', 403, 'Broker principal is not unlocked');
    const generation = this.host.generation;
    const humanProjection = integrationId === 'website'
      ? (await this.metadataReader.read(integrationId, accountId, claims.agent_id)).accounts.find(account =>
        account.accountId === accountId && account.humanItem === true)
      : undefined;
    const humanItemId = humanProjection ? this.metadataReader.humanItemIdFromAccountId(accountId) : null;
    const humanResult = humanItemId
      ? await this.host.itemRepository.findOwnedHumanWebsiteLogin<ItemRow>([humanItemId, keys.userId])
      : { rows: [], rowCount: 0 };
    this.host.requireGeneration(generation);
    const integrationResult = humanResult.rowCount
      ? { rows: [] as ItemRow[], rowCount: 0 }
      : await this.host.itemRepository.findOwnedIntegrationAccount<ItemRow>([
        keys.userId, `${ integrationId }/${ accountId }`,
      ]);
    this.host.requireGeneration(generation);
    const item = humanResult.rows[0] ?? integrationResult.rows[0];
    if (!item) throw new LocalVaultError('policy_denied', 403, 'Credential is unavailable to this caller');
    const plaintext = JSON.parse(await this.host.openItemText(
      { version: 1, ciphertext: item.ciphertext, encryptedItemKey: item.encrypted_item_key },
      keys.userKey,
      { itemId: item.id, ownerId: keys.userId },
    )) as VaultItemPlaintext;
    this.host.requireGeneration(generation);
    const humanWebsiteItem = humanResult.rowCount > 0 && integrationId === 'website';
    if (!humanWebsiteItem && (plaintext.integration?.integrationId !== integrationId || plaintext.integration.accountId !== accountId)) {
      throw new LocalVaultError('policy_denied', 403, 'Credential is unavailable to this caller');
    }

    // Generic integration rows use the broker's persisted row policy. Human website
    // logins keep their encrypted-item policy authority. In both cases, llm_access is
    // only a legacy fallback and cannot turn an owner-only item into an agent grant.
    // The encrypted item and row policy are persisted copies. A disagreement must
    // never widen access: all present copies have to allow a level. Legacy
    // llm_access is consulted only when neither copy contains a policy.
    const policies: AgentPolicy[] = [];
    if (item.agent_policy) policies.push(item.agent_policy);
    if (plaintext.agentPolicy) policies.push(plaintext.agentPolicy);
    if (policies.length === 0) {
      const legacyPolicy = agentPolicyFromLegacyLlmAccess(plaintext.integration.properties?.llm_access);
      if (legacyPolicy) policies.push(legacyPolicy);
    }
    const levels = ['full', 'autofill', 'metadata'] as const;
    const accessLevel = levels.find(level => policies.length > 0 && policies.every(policy =>
      AgentPolicyGate.shared().allows(policy, {
        agentId: claims.agent_id,
        level,
        onServer: false,
      }).allowed,
    )) ?? 'none';

    const values: Record<string, string> = Object.create(null) as Record<string, string>;
    const credentialProperties = new Set<string>();
    if (integrationId === 'website') {
      const login = this.websiteLoginResolver.forListing(item, plaintext, claims.agent_id);
      if (login) {
        for (const property of login.credentialProperties) credentialProperties.add(property);
        if (accessLevel !== 'none') {
          for (const property of login.credentialProperties) {
            if (!['username', 'password'].includes(property)) continue;
            const value = login[property as 'username' | 'password'];
            if (typeof value !== 'string' || !value) continue;
            this.assertCredentialSize(value);
            if (accessLevel === 'full' && login.policy.level === 'full') values[property] = value;
          }
        }
      }
    } else {
      const properties = plaintext.integration.properties ?? {};
      for (const [property, value] of Object.entries(properties)) {
        if (!CREDENTIAL_PROPERTY_PATTERN.test(property) || typeof value !== 'string' || !value) continue;
        this.assertCredentialSize(value);
        credentialProperties.add(property);
        values[property] = value;
      }
      for (const field of ['username', 'password'] as const) {
        const value = BrokerCredentialFields.credentialField(plaintext, field);
        if (typeof value !== 'string' || !value) continue;
        this.assertCredentialSize(value);
        credentialProperties.add(field);
        values[field] = value;
      }
    }
    this.host.requireGeneration(generation);
    return {
      integrationId,
      accountId,
      accessLevel,
      credentialProperties: accessLevel === 'none' ? [] : [...credentialProperties].sort(),
      values: accessLevel === 'full' ? values : {},
    };
  }

  private assertCredentialSize(value: string): void {
    if (Buffer.byteLength(value, 'utf8') > MAX_CREDENTIAL_BYTES) {
      throw new LocalVaultError('invalid_operation', 400, 'Credential value exceeds the allowed size');
    }
  }
}

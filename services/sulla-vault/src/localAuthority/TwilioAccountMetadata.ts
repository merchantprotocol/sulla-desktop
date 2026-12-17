// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentPolicy, VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerIntegrationMetadataResponse } from '../contracts.js';
import { AgentPolicyGate } from './AgentPolicyGate.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { CREDENTIAL_PROPERTY_PATTERN } from './LocalAuthorityLimits.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import { TwilioCredentialFormat } from './TwilioCredentialFormat.js';

export type ProjectedTwilioAccount = BrokerIntegrationMetadataResponse['accounts'][number];

const TWILIO_METADATA_HOSTS: readonly string[] = Object.freeze([
  'api.twilio.com',
  'messaging.twilio.com',
  'voice.twilio.com',
  'trusthub.twilio.com',
  'lookups.twilio.com',
]);
const ACCESS_LEVELS: readonly string[] = Object.freeze(['metadata', 'autofill', 'full']);
const MAX_FRIENDLY_NAME_LENGTH = 120;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

export interface TwilioAccountProjectionInput {
  readonly item:              ItemRow;
  readonly plaintext:         VaultItemPlaintext;
  readonly accountId:         string;
  readonly activeAccountId?:  string;
  readonly requestingAgentId?: string;
}

/**
 * Shared Vault policy resolution and sealed multi-account metadata projection for Twilio.
 * Secrets (auth_token, api_key_secret, password) are never projected at any access level.
 */
export class TwilioAccountMetadata {
  constructor(
    private readonly credentialFormat: TwilioCredentialFormat = new TwilioCredentialFormat(),
    private readonly policyGate: AgentPolicyGate = AgentPolicyGate.shared(),
  ) {}

  /**
   * Column-first effective policy shared by TwilioAuthority and IntegrationAccountMetadataReader
   * so listing visibility and API execution authorization can never diverge.
   */
  static effectivePolicy(
    item: Pick<ItemRow, 'agent_policy'>,
    plaintext: Pick<VaultItemPlaintext, 'agentPolicy'>,
  ): AgentPolicy | undefined {
    return item.agent_policy ?? plaintext.agentPolicy;
  }

  /** Evaluates whether an agent may execute Twilio API calls on `host` (fails closed on askFirst). */
  canAgentUseApi(policy: AgentPolicy | null | undefined, agentId: string, host: string): boolean {
    if (!policy || policy.askFirst === true) return false;
    return this.policyGate.allows(policy, {
      agentId,
      level: 'autofill',
      host,
      onServer: false,
    }).allowed;
  }

  /** Evaluates whether an agent may see a Twilio account in metadata listing (`get_config`). */
  canAgentReadMetadata(policy: AgentPolicy | null | undefined, agentId: string): boolean {
    if (!policy) return false;
    if (Array.isArray(policy.sites) && policy.sites.length > 0) {
      return TWILIO_METADATA_HOSTS.some(host => this.policyGate.allows(policy, {
        agentId,
        level: 'metadata',
        host,
        onServer: false,
      }).allowed);
    }
    return this.policyGate.allows(policy, {
      agentId,
      level: 'metadata',
      onServer: false,
    }).allowed;
  }

  /**
   * Projects one Twilio integration account into sealed metadata.
   * Returns null when an agent caller is not permitted to see this account.
   */
  projectAccount(input: TwilioAccountProjectionInput): ProjectedTwilioAccount | null {
    const { item, plaintext, accountId, activeAccountId, requestingAgentId } = input;
    const effectivePolicy = TwilioAccountMetadata.effectivePolicy(item, plaintext);

    if (requestingAgentId !== undefined && !this.canAgentReadMetadata(effectivePolicy, requestingAgentId)) {
      return null;
    }

    const source = plaintext.integration?.properties ?? {};
    const secrets = this.collectSecrets(source, plaintext);
    const properties: Record<string, string> = {};

    if (this.credentialFormat.isAccountSid(source.account_sid)) {
      properties.account_sid = source.account_sid;
    }
    if (this.credentialFormat.isApiKeySid(source.api_key_sid)) {
      properties.api_key_sid = source.api_key_sid;
    }

    const friendlyName = this.sanitizeFriendlyName(
      source.friendly_name ?? source.account_label ?? plaintext.name,
      accountId,
      secrets,
    );
    properties.friendly_name = friendlyName;

    if (this.credentialFormat.isPhoneNumber(source.default_from_number)) {
      properties.default_from_number = source.default_from_number;
    }

    properties.region = this.credentialFormat.isRegion(source.region) ? source.region : 'us1';

    const hasApiKey = this.credentialFormat.isApiKeySid(source.api_key_sid) &&
      this.credentialFormat.isApiKeySecret(source.api_key_secret);
    const hasAuthToken = this.credentialFormat.isAuthToken(source.auth_token);
    properties.has_api_key = hasApiKey ? 'true' : 'false';
    properties.has_auth_token = hasAuthToken ? 'true' : 'false';

    const llmAccess = this.resolveLlmAccess(effectivePolicy, source);
    if (llmAccess) {
      properties.llm_access = llmAccess;
    }

    if (requestingAgentId !== undefined) {
      properties.usable = this.canAgentUseApi(effectivePolicy, requestingAgentId, 'api.twilio.com') ? 'true' : 'false';
    }

    const explicitStatus = typeof source.connection_status === 'string'
      ? source.connection_status.trim().toLowerCase()
      : '';
    const connected = explicitStatus
      ? ['connected', 'true'].includes(explicitStatus)
      : Boolean(properties.account_sid && (hasApiKey || hasAuthToken));

    return {
      accountId,
      label: friendlyName,
      connected,
      credentialRequired: true,
      active: accountId === activeAccountId,
      revision: item.revision,
      properties,
    };
  }

  /**
   * Resolves activeAccountId for agent callers:
   * configured active account if visible; else the single visible account if accounts.length === 1;
   * else undefined (never falls back to fallbackIds[0]).
   */
  resolveAgentActiveAccountId(
    configuredActive: string | null | undefined,
    visibleAccounts: readonly ProjectedTwilioAccount[],
  ): string | undefined {
    if (typeof configuredActive === 'string' && visibleAccounts.some(account => account.accountId === configuredActive)) {
      return configuredActive;
    }
    if (visibleAccounts.length === 1) {
      return visibleAccounts[0].accountId;
    }
    return undefined;
  }

  private resolveLlmAccess(policy: AgentPolicy | undefined, source: Record<string, unknown>): string | undefined {
    if (policy && typeof policy.level === 'string' && ACCESS_LEVELS.includes(policy.level)) {
      return policy.level;
    }
    if (typeof source.llm_access === 'string' && ACCESS_LEVELS.includes(source.llm_access)) {
      return source.llm_access;
    }
    return undefined;
  }

  private sanitizeFriendlyName(candidate: unknown, fallback: string, secrets: string[]): string {
    const chosen = typeof candidate === 'string' ? candidate.trim() : '';
    const base = chosen && chosen.length <= MAX_FRIENDLY_NAME_LENGTH && !CONTROL_CHAR_PATTERN.test(chosen)
      ? chosen
      : fallback.slice(0, MAX_FRIENDLY_NAME_LENGTH);
    return secrets.length > 0 ? BrokerCredentialFields.redactText(base, secrets) : base;
  }

  private collectSecrets(source: Record<string, unknown>, plaintext: VaultItemPlaintext): string[] {
    const secrets: string[] = [];
    for (const [name, value] of Object.entries(source)) {
      if (CREDENTIAL_PROPERTY_PATTERN.test(name) && typeof value === 'string' && value.length > 0) {
        secrets.push(value);
      }
    }
    if (typeof plaintext.password === 'string' && plaintext.password.length > 0) {
      secrets.push(plaintext.password);
    }
    return secrets;
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerIntegrationMetadataResponse } from '../contracts.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { HumanWebsiteLoginPolicy } from './HumanWebsiteLoginPolicy.js';
import { MAX_CREDENTIAL_BYTES } from './LocalAuthorityLimits.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

/** Projects a personal human Login into only the metadata needed for website routing. */
export class HumanWebsiteLoginAccountProjector {
  constructor(
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly humanWebsiteLoginPolicy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
  ) {}

  project(
    item: ItemRow,
    plaintext: VaultItemPlaintext,
    activeAccountId?: string,
    requestingAgentId?: string,
  ): BrokerIntegrationMetadataResponse['accounts'][number] | null {
    const accountId = this.websiteLoginMetadata.accountIdForHumanItem(item.id);
    const origins = this.websiteLoginMetadata.originsFromItemUris(plaintext.uris);
    if (!accountId || !origins.length) return null;

    const policy = requestingAgentId
      ? this.humanWebsiteLoginPolicy.scopedPolicyFromCopies(item.agent_policy, plaintext.agentPolicy, requestingAgentId)
      : null;
    if (requestingAgentId && !policy) return null;
    const username = BrokerCredentialFields.credentialField(plaintext, 'username') ?? '';
    const password = BrokerCredentialFields.credentialField(plaintext, 'password') ?? '';
    const properties: Record<string, string> = {
      account_label: this.safeLabel(plaintext.name, plaintext, accountId),
      website_url: origins[0],
      website_urls: JSON.stringify(origins),
      agent_policy: policy ? JSON.stringify(policy) : 'null',
      llm_access: policy ? String(policy.level) : 'none',
      agents: policy ? JSON.stringify(policy.agents) : 'null',
    };
    return {
      accountId,
      label: properties.account_label,
      // Same eligibility the fill envelope enforces, so an unusable entry never shadows a usable one.
      connected: Boolean(username && password) && Buffer.byteLength(username) + Buffer.byteLength(password) <= MAX_CREDENTIAL_BYTES,
      credentialRequired: true,
      active: accountId === activeAccountId,
      revision: item.revision,
      properties,
      humanItem: true,
    };
  }

  private safeLabel(value: unknown, item: VaultItemPlaintext, accountId: string): string {
    const normalize = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();
    const untruncatedLabel = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    const normalized = normalize(untruncatedLabel);
    // Present-but-unreadable secret containers cannot be checked, so the title is never trusted (fail closed).
    if (!this.secretContainersReadable(item)) return 'Website login';
    const history = Array.isArray(item.passwordHistory) ? item.passwordHistory : [];
    const sensitiveValues = [
      BrokerCredentialFields.credentialField(item, 'username'),
      BrokerCredentialFields.credentialField(item, 'password'),
      ...history.map(entry => (entry && typeof entry === 'object' ? (entry as { password?: unknown }).password : undefined)),
      item.totp,
      item.notes,
      ...(Array.isArray(item.fields) ? item.fields : []).map(field => field?.value),
      ...(Array.isArray(item.customFields) ? item.customFields : []).map(field => field?.value),
    ].filter((secret): secret is string => typeof secret === 'string' && !!secret.trim());
    if (!untruncatedLabel || normalized === accountId.toLowerCase() || untruncatedLabel.includes('@') ||
        sensitiveValues.some(secret => normalized.includes(normalize(secret)))) return 'Website login';
    return untruncatedLabel.slice(0, 120);
  }

  private secretContainersReadable(item: VaultItemPlaintext): boolean {
    const readableList = (value: unknown, key: string) => value === undefined || value === null ||
      (Array.isArray(value) && value.every(entry => entry !== null && typeof entry === 'object' &&
        ((entry as Record<string, unknown>)[key] === undefined || typeof (entry as Record<string, unknown>)[key] === 'string')));
    const optionalString = (value: unknown) => value === undefined || value === null || typeof value === 'string';
    return readableList(item.passwordHistory, 'password') && readableList(item.fields, 'value') &&
      readableList(item.customFields, 'value') && optionalString(item.totp) && optionalString(item.notes) &&
      optionalString(item.username) && optionalString(item.password);
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerIntegrationMetadataResponse } from '../contracts.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

/** Projects a personal human Login into only the metadata needed for website routing. */
export class HumanWebsiteLoginAccountProjector {
  constructor(private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata()) {}

  project(
    item: ItemRow,
    plaintext: VaultItemPlaintext,
    activeAccountId?: string,
  ): BrokerIntegrationMetadataResponse['accounts'][number] | null {
    const accountId = this.websiteLoginMetadata.accountIdForHumanItem(item.id);
    const origins = this.websiteLoginMetadata.originsFromItemUris(plaintext.uris);
    if (!accountId || !origins.length) return null;

    const policy = plaintext.agentPolicy;
    const username = BrokerCredentialFields.credentialField(plaintext, 'username') ?? '';
    const password = BrokerCredentialFields.credentialField(plaintext, 'password') ?? '';
    const properties: Record<string, string> = {
      account_label: this.safeLabel(plaintext.name, plaintext, accountId),
      website_url: origins[0],
      website_urls: JSON.stringify(origins),
      agent_policy: JSON.stringify(policy ?? null),
      llm_access: policy?.mode === 'agents' ? String(policy.level) : 'none',
      agents: Array.isArray(policy?.agents) ? JSON.stringify(policy.agents) : 'null',
    };
    return {
      accountId,
      label: properties.account_label,
      connected: Boolean(username && password),
      credentialRequired: true,
      active: accountId === activeAccountId,
      revision: item.revision,
      properties,
      humanItem: true,
    };
  }

  private safeLabel(value: unknown, item: VaultItemPlaintext, accountId: string): string {
    const label = typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    const normalized = label.toLowerCase();
    const sensitiveValues = [
      BrokerCredentialFields.credentialField(item, 'username'),
      BrokerCredentialFields.credentialField(item, 'password'),
      item.totp,
      item.notes,
      ...(item.fields ?? []).map(field => field.value),
      ...(item.customFields ?? []).map(field => field.value),
    ].filter((secret): secret is string => typeof secret === 'string' && !!secret.trim());
    if (!label || normalized === accountId.toLowerCase() || label.includes('@') ||
        sensitiveValues.some(secret => normalized.includes(secret.trim().toLowerCase()))) return 'Website login';
    return label;
  }
}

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
    const linkedAccountId = typeof item.integration_ref === 'string' && item.integration_ref.startsWith('website/')
      ? item.integration_ref.slice('website/'.length)
      : '';
    const accountId = linkedAccountId || this.websiteLoginMetadata.accountIdForHumanItem(item.id);
    const integrationUrl = plaintext.integration?.integrationId === 'website'
      ? plaintext.integration.properties?.website_url
      : undefined;
    const integrationOrigin = typeof integrationUrl === 'string' ? this.websiteLoginMetadata.originFrom(integrationUrl) : null;
    const origins = [...new Set([
      ...this.websiteLoginMetadata.originsFromItemUris(plaintext.uris),
      ...(integrationOrigin ? [integrationOrigin] : []),
    ])];
    if (!accountId || !/^[A-Za-z0-9._-]{1,128}$/.test(accountId) || !origins.length) return null;

    const policy = requestingAgentId
      ? this.humanWebsiteLoginPolicy.scopedPolicyFromCopies(item.agent_policy, plaintext.agentPolicy, requestingAgentId)
      : null;
    if (requestingAgentId && !policy) return null;
    const username = BrokerCredentialFields.credentialField(plaintext, 'username') ?? '';
    const password = BrokerCredentialFields.credentialField(plaintext, 'password') ?? '';
    const properties: Record<string, string> = {
      account_label: 'Saved login',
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

}

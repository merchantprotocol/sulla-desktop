// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerIntegrationMetadataResponse } from '../contracts.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import { HumanWebsiteLoginResolver } from './HumanWebsiteLoginResolver.js';
import { HumanWebsiteLoginPolicy } from './HumanWebsiteLoginPolicy.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

/** Projects a personal human Login into only the metadata needed for website routing. */
export class HumanWebsiteLoginAccountProjector {
  constructor(
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly humanWebsiteLoginPolicy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
    private readonly resolver: HumanWebsiteLoginResolver = new HumanWebsiteLoginResolver(websiteLoginMetadata),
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
    if (!requestingAgentId || !accountId || !/^[A-Za-z0-9._-]{1,128}$/.test(accountId)) return null;
    const resolved = this.resolver.resolve(item.integration_ref, plaintext, requestingAgentId);
    if (!resolved) return null;
    const { origins } = resolved;

    const policy = this.humanWebsiteLoginPolicy.scopedPolicyFromCopies(item.agent_policy, plaintext.agentPolicy, requestingAgentId);
    if (!policy) return null;
    const properties: Record<string, string> = {
      account_label: 'Saved login',
      website_url: origins[0],
      website_urls: JSON.stringify(origins),
      agent_policy: JSON.stringify(policy),
      llm_access: policy.level,
      agents: JSON.stringify(policy.agents),
    };
    return {
      accountId,
      label: properties.account_label,
      // Same eligibility the fill envelope enforces, so an unusable entry never shadows a usable one.
      connected: this.resolver.isComplete(resolved),
      credentialRequired: true,
      active: accountId === activeAccountId,
      revision: item.revision,
      properties,
      humanItem: true,
    };
  }

}

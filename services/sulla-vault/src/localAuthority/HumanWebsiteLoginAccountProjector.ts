// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BrokerIntegrationMetadataResponse } from '../contracts.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import type { HumanWebsiteLoginListing } from './HumanWebsiteLoginResolver.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

/** Projects a human Login as display metadata; credential values use the scoped read/fill paths. */
export class HumanWebsiteLoginAccountProjector {
  constructor(
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
  ) {}

  project(
    item: ItemRow,
    { origins, policy, connected, name, url, credentialProperties }: HumanWebsiteLoginListing,
    activeAccountId?: string,
    accountIdOverride?: string,
  ): BrokerIntegrationMetadataResponse['accounts'][number] | null {
    const linkedAccountId = typeof item.integration_ref === 'string' && item.integration_ref.startsWith('website/')
      ? item.integration_ref.slice('website/'.length)
      : '';
    const accountId = linkedAccountId || accountIdOverride || this.websiteLoginMetadata.accountIdForHumanItem(item.id);
    if (!accountId || !/^[A-Za-z0-9._-]{1,128}$/.test(accountId)) return null;
    const properties: Record<string, string> = {
      account_label: typeof name === 'string' ? name : '',
      website_url: policy.level === 'full' && typeof url === 'string' ? url : origins[0],
      website_urls: JSON.stringify(origins),
      agent_policy: JSON.stringify(policy),
      llm_access: policy.level,
      agents: JSON.stringify(policy.agents),
    };
    return {
      accountId,
      label: properties.account_label,
      // Same eligibility the fill envelope enforces, so an unusable entry never shadows a usable one.
      connected,
      credentialRequired: true,
      active: accountId === activeAccountId,
      revision: item.revision,
      properties,
      credentialProperties,
      humanItem: true,
    };
  }

}

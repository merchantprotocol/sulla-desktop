// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { IntegrationService } from '@pkg/agent/services/IntegrationService';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import { HumanWebsiteLoginPolicy } from '../../../../services/sulla-vault/src/localAuthority/HumanWebsiteLoginPolicy.js';
import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';

type WebsiteLoginMetadataService = Pick<IntegrationService, 'getIntegrationValue'>;

/** Reads the live URI/policy metadata used by the human-item Desktop fill gate. */
export class HumanWebsiteLoginAutofillMetadata {
  constructor(
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly humanWebsiteLoginPolicy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
  ) {}

  async forAccount(
    service: WebsiteLoginMetadataService,
    accountId: string,
    fallbackSite?: string,
    agentContext?: ToolExecutionContext,
  ): Promise<{ savedSites: string[]; policyValue?: string }> {
    const [websiteUrls, policy] = await Promise.all([
      service.getIntegrationValue('website', 'website_urls', accountId, { strict: true, agentContext }),
      service.getIntegrationValue('website', 'agent_policy', accountId, { strict: true, agentContext }),
    ]);
    const origins = this.websiteLoginMetadata.originsFromMetadata(websiteUrls?.value);
    const candidateSites = origins.length ? origins : fallbackSite ? [fallbackSite] : [];
    return {
      savedSites: candidateSites.filter(site => this.websiteLoginMetadata.originFrom(site) !== null),
      policyValue: policy?.value,
    };
  }

  canFill(policyValue: unknown, agentId: string, tabUrl: unknown): boolean {
    const level = this.humanWebsiteLoginPolicy.levelForFill(policyValue, agentId, tabUrl);
    return level === 'autofill' || level === 'full';
  }
}

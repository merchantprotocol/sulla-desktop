// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentPolicy, VaultItemPlaintext } from '@sulla/vault-crypto';

import { HumanWebsiteLoginPolicy } from './HumanWebsiteLoginPolicy.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

/** Applies the item policies and the linked account restrictions to an agent-saved login. */
export class AgentWebsiteLoginPolicy {
  constructor(
    private readonly metadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly itemPolicy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
  ) {}

  resolve(row: ItemRow, item: VaultItemPlaintext, agentId: string): AgentPolicy | null {
    const integration = item.integration;
    if (integration?.integrationId !== 'website' || typeof integration.accountId !== 'string' ||
        row.integration_ref !== `website/${ integration.accountId }` ||
        !this.metadata.allowsLinkedAutofill(integration.properties, agentId)) return null;
    return this.itemPolicy.effectivePolicyFromCopies(row.agent_policy, item.agentPolicy, agentId);
  }

  allowsOrigin(policy: AgentPolicy, tabOrigin: string): boolean {
    return this.itemPolicy.allowsOrigin(policy, tabOrigin);
  }
}

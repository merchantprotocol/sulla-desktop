// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentPolicy, VaultItemPlaintext } from '@sulla/vault-crypto';

import { HumanWebsiteLoginPolicy } from './HumanWebsiteLoginPolicy.js';
import type { ItemRow } from './LocalAuthorityTypes.js';

/** Resolves the Vault item's AI-access level for an agent-saved login. */
export class AgentWebsiteLoginPolicy {
  constructor(
    private readonly itemPolicy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
  ) {}

  resolve(row: ItemRow, item: VaultItemPlaintext, _agentId: string): AgentPolicy | null {
    const integration = item.integration;
    if (integration?.integrationId !== 'website' || typeof integration.accountId !== 'string' ||
        row.integration_ref !== `website/${ integration.accountId }`) return null;
    const itemSetting = item.agentPolicy !== undefined
      ? item.agentPolicy
      : row.agent_policy !== undefined ? row.agent_policy : integration.properties?.llm_access;
    return this.itemPolicy.parse(itemSetting);
  }

}

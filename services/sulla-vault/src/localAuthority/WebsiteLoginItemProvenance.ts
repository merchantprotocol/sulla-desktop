// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import { BROKER_IDENTIFIER_PATTERN } from './LocalAuthorityLimits.js';

/** Keeps agent-created website credentials unlisted even when local audit rows are not synced. */
export class WebsiteLoginItemProvenance {
  markAgentCreated(item: VaultItemPlaintext, agentId: string): void {
    item.provenance = { kind: 'agent', agentId };
  }

  isAgentCreated(item: VaultItemPlaintext, accountId: string): boolean {
    // Any present provenance is private-to-agent state; malformed values fail closed as well.
    if (Object.hasOwn(item, 'provenance')) return true;
    return this.matchesLegacyAgentCreateShape(item, accountId);
  }

  isAgentAuthored(item: VaultItemPlaintext, accountId: string, createdByAgent?: boolean): boolean {
    // SQL supplies the audit-backed boolean; an absent marker is unknown and must fail closed.
    return createdByAgent !== false || this.isAgentCreated(item, accountId);
  }

  private matchesLegacyAgentCreateShape(item: VaultItemPlaintext, accountId: string): boolean {
    if (item.name !== `website (${ accountId })`) return false;
    const policy: unknown = item.agentPolicy;
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return false;

    const values = policy as Record<string, unknown>;
    const keys = Object.keys(values);
    if (keys.length !== 7 ||
        !['mode', 'level', 'agents', 'sites', 'expiresAt', 'askFirst', 'allowServerAgents'].every(key => Object.hasOwn(values, key))) {
      return false;
    }
    return values.mode === 'agents' && values.level === 'metadata' &&
      Array.isArray(values.agents) && values.agents.length === 1 &&
      typeof values.agents[0] === 'string' && BROKER_IDENTIFIER_PATTERN.test(values.agents[0]) &&
      Array.isArray(values.sites) && values.sites.length === 0 && values.expiresAt === null &&
      values.askFirst === false && values.allowServerAgents === false;
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentPolicy, AgentAccessLevel } from '@sulla/vault-crypto';

export type HumanWebsiteLoginAccessLevel = AgentAccessLevel | 'none';

/** Reads the Vault item's AI-access level without layering agent, expiry, approval, or site rules on top. */
export class HumanWebsiteLoginPolicy {
  parse(value: unknown): AgentPolicy {
    let candidate = value;
    if (typeof candidate === 'string') {
      try {
        candidate = JSON.parse(candidate) as unknown;
      } catch {
        candidate = undefined;
      }
    }
    const level = candidate && typeof candidate === 'object' && !Array.isArray(candidate)
      ? (candidate as Record<string, unknown>).level
      : undefined;
    return this.policyForLevel(level === 'full' || level === 'autofill' || level === 'metadata' ? level : 'metadata');
  }

  levelForListing(value: unknown, _agentId: string): HumanWebsiteLoginAccessLevel {
    return this.parse(value).level;
  }

  levelForFill(value: unknown, _agentId: string, _tabOrigin: unknown): HumanWebsiteLoginAccessLevel {
    return this.parse(value).level;
  }

  private policyForLevel(level: AgentAccessLevel): AgentPolicy {
    return {
      mode: 'agents',
      level,
      agents: [],
      sites: [],
      expiresAt: null,
      askFirst: false,
      allowServerAgents: true,
    };
  }
}

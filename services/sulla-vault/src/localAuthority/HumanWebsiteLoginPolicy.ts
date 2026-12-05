// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentPolicy, AgentAccessLevel } from '@sulla/vault-crypto';

import { AgentPolicyGate } from './AgentPolicyGate.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

export type HumanWebsiteLoginAccessLevel = AgentAccessLevel | 'none';

/** Validates and evaluates the live policy on a human-owned website Login item. */
export class HumanWebsiteLoginPolicy {
  constructor(
    private readonly gate: AgentPolicyGate = new AgentPolicyGate(),
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
  ) {}

  /** Malformed policy data is never interpreted as a legacy grant. */
  parse(value: unknown): AgentPolicy | null {
    let candidate = value;
    if (typeof candidate === 'string') {
      try {
        candidate = JSON.parse(candidate) as unknown;
      } catch {
        return null;
      }
    }
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
    const policy = candidate as Record<string, unknown>;
    if ((policy.mode !== 'agents' && policy.mode !== 'only_me') ||
        (policy.level !== 'metadata' && policy.level !== 'autofill' && policy.level !== 'full') ||
        !Array.isArray(policy.agents) || !policy.agents.every(agent => typeof agent === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(agent)) ||
        !Array.isArray(policy.sites) || !policy.sites.every(site => typeof site === 'string' && !!this.policySiteHost(site)) ||
        (policy.expiresAt !== null && (typeof policy.expiresAt !== 'string' || !Number.isFinite(Date.parse(policy.expiresAt)))) ||
        typeof policy.askFirst !== 'boolean' || typeof policy.allowServerAgents !== 'boolean') {
      return null;
    }
    return policy as unknown as AgentPolicy;
  }

  /** Listing ignores site restrictions but still enforces mode, level, agent, and expiry. */
  levelForListing(value: unknown, agentId: string): HumanWebsiteLoginAccessLevel {
    return this.levelFor(value, agentId);
  }

  /** Fill requires a matching saved site and, when configured, an exact allowed policy host. */
  levelForFill(value: unknown, agentId: string, tabOrigin: unknown): HumanWebsiteLoginAccessLevel {
    const policy = this.parse(value);
    if (!policy) return 'none';
    const level = this.levelForPolicy(policy, agentId);
    if (level === 'none' || policy.sites.length === 0) return level;
    const tabHost = this.websiteLoginMetadata.sitePartsFrom(tabOrigin)?.hostname.toLowerCase();
    if (!tabHost || !policy.sites.some(site => this.policySiteHost(site) === tabHost)) return 'none';
    return level;
  }

  private levelFor(value: unknown, agentId: string): HumanWebsiteLoginAccessLevel {
    const policy = this.parse(value);
    return policy ? this.levelForPolicy(policy, agentId) : 'none';
  }

  private levelForPolicy(policy: AgentPolicy, agentId: string): HumanWebsiteLoginAccessLevel {
    if (policy.mode !== 'agents' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(agentId.trim())) return 'none';
    // Sites are checked by exact canonical host below; do not let the domain policy's suffix
    // semantics widen the new human-item path. The rest of the shared gate remains authoritative.
    const decision = this.gate.allows({ ...policy, sites: [] }, { agentId, level: 'autofill' });
    return decision.allowed ? policy.level : 'none';
  }

  private policySiteHost(value: string): string | null {
    const host = value.trim().toLowerCase();
    if (!host) return null;
    try {
      const url = new URL(`https://${ host }`);
      return url.hostname.toLowerCase() === host && !url.port && url.pathname === '/' && !url.search && !url.hash
        ? host
        : null;
    } catch {
      return null;
    }
  }
}

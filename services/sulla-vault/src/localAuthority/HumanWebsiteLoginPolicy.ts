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
    const candidatePolicy = candidate as Record<string, unknown>;
    const policy = { ...candidatePolicy };
    // Schema compatibility: old policies omitted `agents`, whose schema
    // semantics are the same as an empty allow-list. A present malformed
    // value must still fail closed.
    if (!Object.hasOwn(candidatePolicy, 'agents')) policy.agents = [];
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

  /** Both persisted copies must independently grant the same operation. */
  levelForListingFromCopies(databasePolicy: unknown, encryptedPolicy: unknown, agentId: string): HumanWebsiteLoginAccessLevel {
    const databaseLevel = this.levelForListing(databasePolicy, agentId);
    const encryptedLevel = this.levelForListing(encryptedPolicy, agentId);
    return this.restrictiveLevel(databaseLevel, encryptedLevel);
  }

  levelForFillFromCopies(databasePolicy: unknown, encryptedPolicy: unknown, agentId: string, tabOrigin: unknown): HumanWebsiteLoginAccessLevel {
    const databasePolicyValue = this.parse(databasePolicy);
    const encryptedPolicyValue = this.parse(encryptedPolicy);
    if (!databasePolicyValue || !encryptedPolicyValue) return 'none';
    const databaseLevel = this.levelForFill(databasePolicyValue, agentId, tabOrigin);
    const encryptedLevel = this.levelForFill(encryptedPolicyValue, agentId, tabOrigin);
    return this.restrictiveLevel(databaseLevel, encryptedLevel);
  }

  /** Safe policy metadata for one already-authorized agent; never includes other agent IDs. */
  scopedPolicyFromCopies(databasePolicy: unknown, encryptedPolicy: unknown, agentId: string): AgentPolicy | null {
    const database = this.parse(databasePolicy);
    const encrypted = this.parse(encryptedPolicy);
    if (!database || !encrypted || database.askFirst || encrypted.askFirst) return null;
    const level = this.restrictiveLevel(
      this.levelForListing(database, agentId),
      this.levelForListing(encrypted, agentId),
    );
    if (level !== 'autofill' && level !== 'full') return null;
    const host = (site: string) => this.policySiteHost(site);
    const sites = database.sites.length === 0 ? encrypted.sites
      : encrypted.sites.length === 0 ? database.sites
        : database.sites.filter(site => encrypted.sites.some(other => host(other) !== null && host(other) === host(site)));
    // Two restricted copies with no common site allow no site; [] would read as unrestricted.
    if (sites.length === 0 && (database.sites.length > 0 || encrypted.sites.length > 0)) return null;
    const expiries = [database.expiresAt, encrypted.expiresAt].filter((expiry): expiry is string => typeof expiry === 'string');
    const expiresAt = expiries.sort((left, right) => Date.parse(left) - Date.parse(right))[0] ?? null;
    return { mode: 'agents', level, agents: [agentId], sites, expiresAt, askFirst: false, allowServerAgents: false };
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

  private restrictiveLevel(left: HumanWebsiteLoginAccessLevel, right: HumanWebsiteLoginAccessLevel): HumanWebsiteLoginAccessLevel {
    const rank: Record<HumanWebsiteLoginAccessLevel, number> = { none: 0, metadata: 1, autofill: 2, full: 3 };
    return rank[left] <= rank[right] ? left : right;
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

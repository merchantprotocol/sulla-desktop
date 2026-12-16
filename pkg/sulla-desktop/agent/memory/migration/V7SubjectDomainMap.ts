// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MultiDomainObservationDomain } from '../MultiDomainObservationContracts';

export interface V7SubjectDomainRule {
  readonly domain: MultiDomainObservationDomain;
  readonly why: string;
  readonly slugs: readonly string[];
}

/**
 * v7 subject slug -> memory domain for migration v7-subject-memory@1.
 *
 * Derived once (2026-12-16) from the live subject_memory.subjects list (116 subjects; parent tree and overview),
 * following the manager's rule: non-global subjects go to projects, except business/company areas with no
 * software-project meaning (business) and the runtime substrate (environment). A slug that is missing here is
 * unknown and its items are migrated as ambiguous. 'global' is not a subject here: items scoped only to global
 * are routed by kind/ptype in V7DomainMigrationSql.
 */
export class V7SubjectDomainMap {
  static readonly RULES: readonly V7SubjectDomainRule[] = Object.freeze([
    {
      domain: 'environment',
      why:    'Runtime substrate: the Sulla VM, Docker, host infrastructure, and the hosting edge where sites run.',
      slugs:  [
    'cloudflare', 'infrastructure', 'sulla-docker', 'sulla-vm',
      ],
    },
    {
      domain: 'business',
      why:    'Business/company areas, clients and ventures with no software-project meaning (sales, wholesale, merch, marketing content, a reimbursement case).',
      slugs:  [
    'ai-ea-content', 'business', 'data-ripple', 'equipment-commerce', 'marketing', 'merchant-protocol',
    'selkirk-distributing', 'towels-direct', 'travel-merch-brand',
      ],
    },
    {
      domain: 'human',
      why:    'The person subject for Jonathon himself (0 items at derivation time).',
      slugs:  [
    'jonathon',
      ],
    },
    {
      domain: 'projects',
      why:    'Everything else: software projects, Sulla systems and tools, and the coding/personal/research areas (the rule sends every other non-global subject to projects).',
      slugs:  [
    'city-traffic-sim', 'coding', 'contractor-portal', 'crypto-wallet-app', 'dispatcher', 'dsd-route-app',
    'facebook-lead-tracker', 'ghost-agent', 'github', 'gold-wash-plant', 'home-server-recovery', 'hook-lab',
    'kids-business-game', 'lead-relay', 'memory-system', 'pascal-landscape-pack', 'personal', 'projects',
    'remodel-3d-bom', 'research', 'ripplecore', 'ripplecore-ai-estimator', 'ripplecore-audio-driver',
    'ripplecore-call-center', 'ripplecore-custom-agents', 'ripplecore-subscriptions', 'rippler-home', 'seek-mobile',
    'seek-workers', 'selkirk-erp', 'sulla', 'sulla-agents', 'sulla-capture-studio', 'sulla-channels', 'sulla-chat',
    'sulla-cloud', 'sulla-decide', 'sulla-desktop', 'sulla-extensions', 'sulla-file-format', 'sulla-files',
    'sulla-functions', 'sulla-fuse', 'sulla-heartbeat', 'sulla-identity', 'sulla-marketplace', 'sulla-media-studio',
    'sulla-memory', 'sulla-mobile', 'sulla-noir-theme', 'sulla-plugins', 'sulla-projects', 'sulla-repo-agent-runtime',
    'sulla-repo-services', 'sulla-repository', 'sulla-secretary-mode', 'sulla-server', 'sulla-tools',
    'sulla-use-cases', 'sulla-vault', 'sulla-workflows', 'sullaworks', 'sun-report', 'terraza-restaurant-site',
    'tool-agents', 'tool-applescript', 'tool-bookmarks', 'tool-bridge', 'tool-browser', 'tool-calendar',
    'tool-capture', 'tool-chat', 'tool-docker', 'tool-extensions', 'tool-files', 'tool-function', 'tool-gdrive',
    'tool-github', 'tool-ledger', 'tool-marketplace', 'tool-memory', 'tool-meta', 'tool-mobile', 'tool-models',
    'tool-notify', 'tool-observation', 'tool-pg', 'tool-redis', 'tool-reflex', 'tool-rules', 'tool-secretary',
    'tool-settings', 'tool-skills', 'tool-slack', 'tool-ui', 'tool-vault', 'tool-workflow', 'trueup',
    'ultimatesweepers', 'use-cases', 'wholehearted',
      ],
    },
  ]);

  private readonly bySlug: ReadonlyMap<string, MultiDomainObservationDomain>;

  constructor(rules: readonly V7SubjectDomainRule[] = V7SubjectDomainMap.RULES) {
    const bySlug = new Map<string, MultiDomainObservationDomain>();
    for (const rule of rules) {
      for (const slug of rule.slugs) {
        if (bySlug.has(slug)) throw new Error(`v7 subject ${ slug } is mapped to more than one domain`);
        bySlug.set(slug, rule.domain);
      }
    }
    this.bySlug = bySlug;
  }

  domainOf(slug: string): MultiDomainObservationDomain | null {
    return this.bySlug.get(slug) ?? null;
  }

  entries(): readonly (readonly [string, MultiDomainObservationDomain])[] {
    return [...this.bySlug.entries()].sort(([a], [b]) => a.localeCompare(b));
  }
}

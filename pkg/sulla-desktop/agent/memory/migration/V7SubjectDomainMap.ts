// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MultiDomainObservationDomain } from '../MultiDomainObservationContracts';

export interface V7SubjectDomainRule {
  readonly domain: MultiDomainObservationDomain;
  readonly why: string;
  readonly slugs: readonly string[];
  /**
   * How specific these subjects are, used by @2 to resolve an item scoped to subjects in different domains
   * (lowest wins): 1 = a concrete project/client/person, 2 = a system or tool, 3 = a broad area. Default 1.
   */
  readonly specificity?: number;
}

/**
 * v7 subject slug -> memory domain. RULES is migration v7-subject-memory@1 (as applied; do not change);
 * RULES_V2 is the v7-subject-memory@2 re-home map.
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

  /**
   * v7-subject-memory@2 (2026-12-16), from the live subject_memory.subjects tree (kind and parent), following the
   * Product Owner's re-home rule:
   *  - Sulla knowledge (how Sulla itself works: the 'sulla' area and every Sulla system subject, sulla-* and the
   *    Sulla-owned systems use-cases / dispatcher / projects) and every tool-* how-to -> environment.
   *  - Sulla PRODUCTS that v7 files as kind 'project' (sulla-desktop, sulla-cloud, sulla-mobile, sulla-server,
   *    sulla-media-studio, sulla-noir-theme) hold product build/design rules -> stay in projects.
   *  - 'personal' and 'jonathon' (Jonathon himself) -> human.
   *  - Slugs used by items but missing from the subject list are placed by name (business-model -> business;
   *    pascal-editor, sulla-video-editor, video -> projects) instead of staying ambiguous.
   * specificity follows the v7 subject kind: project/client/person 1, system/tool 2, major area 3.
   */
  static readonly RULES_V2: readonly V7SubjectDomainRule[] = Object.freeze([
    {
      domain:      'environment',
      specificity: 2,
      why:         'Sulla systems (kind system): how Sulla itself works, its runtime substrate, and the hosting edge.',
      slugs:       [
    'dispatcher', 'projects', 'sulla-agents', 'sulla-capture-studio', 'sulla-channels', 'sulla-chat', 'sulla-decide',
    'sulla-docker', 'sulla-extensions', 'sulla-file-format', 'sulla-files', 'sulla-functions', 'sulla-fuse',
    'sulla-heartbeat', 'sulla-identity', 'sulla-marketplace', 'sulla-memory', 'sulla-plugins', 'sulla-projects',
    'sulla-repo-agent-runtime', 'sulla-repo-services', 'sulla-repository', 'sulla-secretary-mode', 'sulla-tools',
    'sulla-use-cases', 'sulla-vault', 'sulla-vm', 'sulla-workflows', 'use-cases',
      ],
    },
    {
      domain:      'environment',
      specificity: 2,
      why:         'Tool how-tos (kind tool): the Sulla tool catalog and Cloudflare, the hosting edge.',
      slugs:       [
    'cloudflare', 'tool-agents', 'tool-applescript', 'tool-bookmarks', 'tool-bridge', 'tool-browser', 'tool-calendar',
    'tool-capture', 'tool-chat', 'tool-docker', 'tool-extensions', 'tool-files', 'tool-function', 'tool-gdrive',
    'tool-github', 'tool-ledger', 'tool-marketplace', 'tool-memory', 'tool-meta', 'tool-mobile', 'tool-models',
    'tool-notify', 'tool-observation', 'tool-pg', 'tool-redis', 'tool-reflex', 'tool-rules', 'tool-secretary',
    'tool-settings', 'tool-skills', 'tool-slack', 'tool-ui', 'tool-vault', 'tool-workflow',
      ],
    },
    {
      domain:      'environment',
      specificity: 3,
      why:         'Broad areas about Sulla and the infrastructure it runs on.',
      slugs:       ['infrastructure', 'sulla'],
    },
    {
      domain:      'business',
      specificity: 1,
      why:         'Business ventures and clients with no software-project meaning.',
      slugs:       [
    'ai-ea-content', 'business-model', 'data-ripple', 'equipment-commerce', 'merchant-protocol', 'selkirk-distributing',
    'towels-direct', 'travel-merch-brand',
      ],
    },
    {
      domain:      'business',
      specificity: 3,
      why:         'Broad business and marketing areas.',
      slugs:       ['business', 'marketing'],
    },
    {
      domain:      'human',
      specificity: 1,
      why:         'Jonathon himself (person subject).',
      slugs:       ['jonathon'],
    },
    {
      domain:      'human',
      specificity: 3,
      why:         "Jonathon's personal life: his home, devices and purchases.",
      slugs:       ['personal'],
    },
    {
      domain:      'projects',
      specificity: 1,
      why:         'Software and product projects, including the Sulla products Jonathon builds.',
      slugs:       [
    'city-traffic-sim', 'contractor-portal', 'crypto-wallet-app', 'dsd-route-app', 'facebook-lead-tracker',
    'ghost-agent', 'gold-wash-plant', 'home-server-recovery', 'hook-lab', 'kids-business-game', 'lead-relay',
    'memory-system', 'pascal-editor', 'pascal-landscape-pack', 'remodel-3d-bom', 'ripplecore', 'ripplecore-ai-estimator',
    'ripplecore-audio-driver', 'ripplecore-call-center', 'ripplecore-custom-agents', 'ripplecore-subscriptions',
    'rippler-home', 'seek-mobile', 'seek-workers', 'selkirk-erp', 'sulla-cloud', 'sulla-desktop', 'sulla-media-studio',
    'sulla-mobile', 'sulla-noir-theme', 'sulla-server', 'sulla-video-editor', 'sullaworks', 'sun-report',
    'terraza-restaurant-site', 'trueup', 'ultimatesweepers', 'video', 'wholehearted',
      ],
    },
    {
      domain:      'projects',
      specificity: 2,
      why:         'GitHub, the code host used by every project.',
      slugs:       ['github'],
    },
    {
      domain:      'projects',
      specificity: 3,
      why:         'Broad coding and research areas.',
      slugs:       ['coding', 'research'],
    },
  ]);

  private readonly bySlug: ReadonlyMap<string, MultiDomainObservationDomain>;

  private readonly specificityBySlug: ReadonlyMap<string, number>;

  constructor(rules: readonly V7SubjectDomainRule[] = V7SubjectDomainMap.RULES) {
    const bySlug = new Map<string, MultiDomainObservationDomain>();
    const specificityBySlug = new Map<string, number>();
    for (const rule of rules) {
      for (const slug of rule.slugs) {
        if (bySlug.has(slug)) throw new Error(`v7 subject ${ slug } is mapped to more than one domain`);
        bySlug.set(slug, rule.domain);
        specificityBySlug.set(slug, rule.specificity ?? 1);
      }
    }
    this.bySlug = bySlug;
    this.specificityBySlug = specificityBySlug;
  }

  /** The @2 re-home map. */
  static v2(): V7SubjectDomainMap {
    return new V7SubjectDomainMap(V7SubjectDomainMap.RULES_V2);
  }

  domainOf(slug: string): MultiDomainObservationDomain | null {
    return this.bySlug.get(slug) ?? null;
  }

  specificityOf(slug: string): number {
    return this.specificityBySlug.get(slug) ?? 1;
  }

  entries(): readonly (readonly [string, MultiDomainObservationDomain])[] {
    return [...this.bySlug.entries()].sort(([a], [b]) => a.localeCompare(b));
  }
}

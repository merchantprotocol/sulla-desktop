// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MultiDomainObservationDomain } from './MultiDomainObservationContracts';

export interface MemoryPackDomainRule {
  readonly domain: MultiDomainObservationDomain;
  readonly why:    string;
  readonly slugs:  readonly string[];
}

/**
 * Maps memory-pack subject slugs to one of the eight memory domains:
 *  - Sulla systems, runtime substrate, hosting edge, and tool how-tos -> environment.
 *  - Business ventures, clients, and broad business/marketing areas -> business.
 *  - Personal and primary human subjects -> human.
 *  - Software and product projects, GitHub, and broad coding/research areas -> projects.
 */
export class MemoryPackDomainMap {
  static readonly RULES: readonly MemoryPackDomainRule[] = Object.freeze([
    {
      domain: 'environment',
      why:    'Sulla systems: how Sulla itself works, its runtime substrate, and the hosting edge.',
      slugs:  [
        'dispatcher', 'projects', 'sulla-agents', 'sulla-capture-studio', 'sulla-channels', 'sulla-chat', 'sulla-decide',
        'sulla-docker', 'sulla-extensions', 'sulla-file-format', 'sulla-files', 'sulla-functions', 'sulla-fuse',
        'sulla-heartbeat', 'sulla-identity', 'sulla-marketplace', 'sulla-memory', 'sulla-plugins', 'sulla-projects',
        'sulla-repo-agent-runtime', 'sulla-repo-services', 'sulla-repository', 'sulla-secretary-mode', 'sulla-tools',
        'sulla-use-cases', 'sulla-vault', 'sulla-vm', 'sulla-workflows', 'use-cases',
      ],
    },
    {
      domain: 'environment',
      why:    'Tool how-tos: the Sulla tool catalog and Cloudflare, the hosting edge.',
      slugs:  [
        'cloudflare', 'tool-agents', 'tool-applescript', 'tool-bookmarks', 'tool-bridge', 'tool-browser', 'tool-calendar',
        'tool-capture', 'tool-chat', 'tool-docker', 'tool-extensions', 'tool-files', 'tool-function', 'tool-gdrive',
        'tool-github', 'tool-ledger', 'tool-marketplace', 'tool-memory', 'tool-meta', 'tool-mobile', 'tool-models',
        'tool-notify', 'tool-observation', 'tool-pg', 'tool-redis', 'tool-reflex', 'tool-rules', 'tool-secretary',
        'tool-settings', 'tool-skills', 'tool-slack', 'tool-ui', 'tool-vault', 'tool-workflow',
      ],
    },
    {
      domain: 'environment',
      why:    'Broad areas about Sulla and the infrastructure it runs on.',
      slugs:  ['infrastructure', 'sulla'],
    },
    {
      domain: 'business',
      why:    'Business ventures and clients with no software-project meaning.',
      slugs:  [
        'ai-ea-content', 'business-model', 'data-ripple', 'equipment-commerce', 'merchant-protocol', 'selkirk-distributing',
        'towels-direct', 'travel-merch-brand',
      ],
    },
    {
      domain: 'business',
      why:    'Broad business and marketing areas.',
      slugs:  ['business', 'marketing'],
    },
    {
      domain: 'human',
      why:    'Primary human person subject.',
      slugs:  ['jonathon'],
    },
    {
      domain: 'human',
      why:    'Personal life: home, devices, and purchases.',
      slugs:  ['personal'],
    },
    {
      domain: 'projects',
      why:    'Software and product projects, including Sulla product repositories.',
      slugs:  [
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
      domain: 'projects',
      why:    'GitHub, the code host used by software projects.',
      slugs:  ['github'],
    },
    {
      domain: 'projects',
      why:    'Broad coding and research areas.',
      slugs:  ['coding', 'research'],
    },
  ]);

  private readonly bySlug: ReadonlyMap<string, MultiDomainObservationDomain>;

  constructor(rules: readonly MemoryPackDomainRule[] = MemoryPackDomainMap.RULES) {
    const bySlug = new Map<string, MultiDomainObservationDomain>();
    for (const rule of rules) {
      for (const slug of rule.slugs) {
        if (bySlug.has(slug)) throw new Error(`Memory pack subject ${ slug } is mapped to more than one domain`);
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

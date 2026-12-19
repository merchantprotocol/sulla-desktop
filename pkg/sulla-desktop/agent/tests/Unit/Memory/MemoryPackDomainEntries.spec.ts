// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import {
  MemoryPackDomainEntryBuilder,
  MemoryPackSubjectDomainResolver,
  type MemoryPackItem,
  type MemoryPackSubject,
  type ParsedMemoryPack,
} from '../../../memory/MemoryPackDomainEntries';
import { MemoryPackDomainMap } from '../../../memory/MemoryPackDomainMap';
import { MemoryPackItemLabelMap, type MemoryPackItemLabel } from '../../../memory/MemoryPackItemLabelMap';

function makeSubject(overrides: Partial<MemoryPackSubject> & { slug: string }): MemoryPackSubject {
  return {
    slug:     overrides.slug,
    front:    overrides.front ?? {},
    body:     overrides.body ?? '',
    file:     overrides.file ?? `subjects/${ overrides.slug }.md`,
    overview: overrides.overview ?? '',
    items:    overrides.items ?? [],
  };
}

describe('MemoryPackDomainMap', () => {
  // Story: Memory pack subjects keep mapping to the exact same eight domains after V7DomainMigration removal
  // Asked: 2026-12-17 · Source: FEATURE-remove-remaining-v7-code.md & ACCEPTANCE-remove-remaining-v7-code.md (AC1)
  // Catches: dropped or misrouted slugs when migrating RULES_V2 into MemoryPackDomainMap
  it('maps all 119 configured slugs cleanly and returns null for unknown slugs', () => {
    const map = new MemoryPackDomainMap();
    const entries = map.entries();

    expect(entries).toHaveLength(119);
    // Explicit domain overrides preserved verbatim from RULES_V2
    expect(map.domainOf('sulla')).toBe('environment');
    expect(map.domainOf('sulla-files')).toBe('environment');
    expect(map.domainOf('tool-github')).toBe('environment');
    expect(map.domainOf('sulla-desktop')).toBe('projects');
    expect(map.domainOf('sulla-cloud')).toBe('projects');
    expect(map.domainOf('sulla-mobile')).toBe('projects');
    expect(map.domainOf('github')).toBe('projects');
    expect(map.domainOf('business')).toBe('business');
    expect(map.domainOf('merchant-protocol')).toBe('business');
    expect(map.domainOf('jonathon')).toBe('human');
    expect(map.domainOf('personal')).toBe('human');
    expect(map.domainOf('unmapped-synthetic-slug')).toBeNull();
  });

  // Story: Duplicate subject mappings fail fast so no pack subject silently routes to the wrong domain
  // Asked: 2026-12-17 · Source: FEATURE-remove-remaining-v7-code.md & ACCEPTANCE-remove-remaining-v7-code.md (AC1)
  // Catches: silent overwrite when a slug is declared under two domain rules
  it('throws when the same subject slug appears in more than one rule', () => {
    expect(() => new MemoryPackDomainMap([
      { domain: 'environment', why: 'first', slugs: ['dup-slug'] },
      { domain: 'projects', why: 'second', slugs: ['dup-slug'] },
    ])).toThrow(/dup-slug/);
  });
});

describe('MemoryPackItemLabelMap', () => {
  // Story: Seeded and pack items preserve canonical labels, nouns, and fact/inference levels after v7 removal
  // Asked: 2026-12-17 · Source: FEATURE-remove-remaining-v7-code.md & ACCEPTANCE-remove-remaining-v7-code.md (AC1)
  // Catches: wrong label prefix, wrong noun, or seeded items downgraded from fact to inference
  it('maps kind/ptype to canonical labels, nouns, and observation levels', () => {
    const map = new MemoryPackItemLabelMap();

    expect(map.labelOf('policy', 'do')).toBe('DO');
    expect(map.labelOf('conclusion', 'do')).toBe('DO');
    expect(map.labelOf('policy', 'dont')).toBe("DON'T");
    expect(map.labelOf('policy', 'lesson')).toBe('LESSON');
    expect(map.labelOf('policy', 'direction')).toBe('DECIDED');
    expect(map.labelOf('policy', 'preference')).toBe('PREFER');
    expect(map.labelOf('conclusion', null)).toBe('TRUE');
    expect(map.labelOf('policy', null)).toBe('DO');
    expect(map.labelOf('unknown-kind', 'unknown-ptype')).toBe(MemoryPackItemLabelMap.FALLBACK_LABEL);
    expect(MemoryPackItemLabelMap.FALLBACK_LABEL).toBe('TRUE');

    const expectedNouns: Record<MemoryPackItemLabel, string> = {
      'DO':      'rule',
      "DON'T":   'rule',
      'LESSON':  'lesson',
      'DECIDED': 'decision',
      'TRUE':    'fact',
      'PREFER':  'preference',
    };
    for (const [label, noun] of Object.entries(expectedNouns)) {
      expect(map.nounOf(label as MemoryPackItemLabel)).toBe(noun);
    }

    expect(map.levelOf('user_stated')).toBe('fact');
    expect(map.levelOf('seeded')).toBe('fact');
    expect(map.levelOf('inferred')).toBe('inference');
    expect(map.levelOf('')).toBe('inference');
  });
});

describe('MemoryPackSubjectDomainResolver', () => {
  // Story: Unmapped child subjects inherit their mapped ancestor domain, stay cycle-safe, and fall back to KIND_DOMAINS
  // Asked: 2026-12-17 · Source: FEATURE-remove-remaining-v7-code.md & ACCEPTANCE-remove-remaining-v7-code.md (AC1)
  // Catches: broken parent-chain lookup, infinite loop on parent cycles, or wrong kind/default fallback
  it('resolves explicit map, parent-chain inheritance, cycle safety, and kind fallbacks', () => {
    const resolver = new MemoryPackSubjectDomainResolver();
    const subjects = new Map<string, MemoryPackSubject>([
      ['sulla-desktop', makeSubject({ slug: 'sulla-desktop' })],
      ['child-of-desktop', makeSubject({ slug: 'child-of-desktop', front: { parent: 'sulla-desktop', kind: 'tool' } })],
      ['grandchild-of-desktop', makeSubject({ slug: 'grandchild-of-desktop', front: { parent: 'child-of-desktop' } })],
      ['cycle-a', makeSubject({ slug: 'cycle-a', front: { parent: 'cycle-b', kind: 'person' } })],
      ['cycle-b', makeSubject({ slug: 'cycle-b', front: { parent: 'cycle-a' } })],
      ['global-child', makeSubject({ slug: 'global-child', front: { parent: 'global', kind: 'client' } })],
      ['tool-subject', makeSubject({ slug: 'tool-subject', front: { kind: 'tool' } })],
      ['system-subject', makeSubject({ slug: 'system-subject', front: { kind: 'system' } })],
      ['person-subject', makeSubject({ slug: 'person-subject', front: { kind: 'person' } })],
      ['business-subject', makeSubject({ slug: 'business-subject', front: { kind: 'business' } })],
      ['untyped-subject', makeSubject({ slug: 'untyped-subject' })],
    ]);

    expect(resolver.domainOf('grandchild-of-desktop', subjects)).toBe('projects');
    expect(resolver.domainOf('cycle-a', subjects)).toBe('human');
    expect(resolver.domainOf('cycle-b', subjects)).toBe('projects');
    expect(resolver.domainOf('global-child', subjects)).toBe('business');
    expect(resolver.domainOf('tool-subject', subjects)).toBe('environment');
    expect(resolver.domainOf('system-subject', subjects)).toBe('environment');
    expect(resolver.domainOf('person-subject', subjects)).toBe('human');
    expect(resolver.domainOf('business-subject', subjects)).toBe('business');
    expect(resolver.domainOf('untyped-subject', subjects)).toBe('projects');
  });
});

describe('MemoryPackDomainEntryBuilder', () => {
  // Story: Pack entries emit exact label markers, bare legacyContent for row adoption, overviews, and skills
  // Asked: 2026-12-17 · Source: FEATURE-remove-remaining-v7-code.md & ACCEPTANCE-remove-remaining-v7-code.md (AC1, AC4)
  // Catches: broken marker prefix parity (including omitting TRUE:) or legacyContent mismatch causing duplicate rows
  it('renders exact marker prefixes, omits fallback TRUE marker, preserves legacyContent, and builds overview/skill entries', () => {
    const items: MemoryPackItem[] = [
      { id: 'seed:sulla-desktop:1', subject: 'sulla-desktop', kind: 'policy', ptype: 'do', text: 'Run focused tests.', why: 'Keeps CI fast.' },
      { id: 'seed:sulla-desktop:2', subject: 'sulla-desktop', kind: 'policy', ptype: 'dont', text: 'Never edit migrations.', why: null },
      { id: 'seed:sulla-desktop:3', subject: 'sulla-desktop', kind: 'policy', ptype: 'lesson', text: 'Check allowlist.', why: null },
      { id: 'seed:sulla-desktop:4', subject: 'sulla-desktop', kind: 'policy', ptype: 'direction', text: 'Use eight domains.', why: null },
      { id: 'seed:sulla-desktop:5', subject: 'sulla-desktop', kind: 'policy', ptype: 'preference', text: 'Short updates.', why: null },
      { id: 'seed:sulla-desktop:6', subject: 'sulla-desktop', kind: 'conclusion', ptype: null, text: 'Runs on Electron.', why: 'Cross-platform shell.' },
    ];
    const pack: ParsedMemoryPack = {
      version:  14,
      hash:     'synthetic-hash',
      subjects: [
        makeSubject({
          slug:     'sulla-desktop',
          front:    { name: 'Sulla Desktop' },
          overview: 'Autonomous desktop platform.',
          items,
        }),
      ],
      skills: [
        {
          file:  'skills/triage.md',
          front: {
            slug:            'triage',
            label:           'Triage issue',
            trigger_when:    'When a test fails',
            trigger_actions: ['diagnose', 'report'],
            trigger_phrases: ['why did ci fail'],
            scope:           ['sulla-desktop'],
          },
          body: 'Inspect logs first.',
        },
      ],
    };

    const entries = new MemoryPackDomainEntryBuilder().build(pack, {
      namespace: 'seed:',
      label:     'core memory seed v14',
    });

    const byKey = new Map(entries.map(entry => [entry.key, entry]));

    expect(byKey.get('seed:overview/sulla-desktop')).toMatchObject({
      domain:  'projects',
      content: 'Sulla Desktop (overview): Autonomous desktop platform.',
      level:   'fact',
    });

    expect(byKey.get('seed:sulla-desktop:1')).toMatchObject({
      domain:        'projects',
      content:       'Sulla Desktop (rule): DO: Run focused tests. Why: Keeps CI fast.',
      legacyContent: 'Sulla Desktop (rule): Run focused tests.',
      level:         'fact',
    });
    expect(byKey.get('seed:sulla-desktop:2')?.content).toBe("Sulla Desktop (rule): DON'T: Never edit migrations.");
    expect(byKey.get('seed:sulla-desktop:2')?.legacyContent).toBe('Sulla Desktop (rule): Never edit migrations.');
    expect(byKey.get('seed:sulla-desktop:3')?.content).toBe('Sulla Desktop (lesson): LESSON: Check allowlist.');
    expect(byKey.get('seed:sulla-desktop:4')?.content).toBe('Sulla Desktop (decision): DECIDED: Use eight domains.');
    expect(byKey.get('seed:sulla-desktop:5')?.content).toBe('Sulla Desktop (preference): PREFER: Short updates.');
    // Fallback label TRUE must NOT emit a "TRUE: " marker prefix.
    expect(byKey.get('seed:sulla-desktop:6')).toMatchObject({
      content:       'Sulla Desktop (fact): Runs on Electron. Why: Cross-platform shell.',
      legacyContent: 'Sulla Desktop (fact): Runs on Electron.',
      level:         'fact',
    });

    const skillEntry = byKey.get('seed:skills/triage');
    expect(skillEntry?.domain).toBe('skills');
    expect(skillEntry?.level).toBe('fact');
    expect(skillEntry?.content).toBe([
      'Skill triage: Triage issue',
      'When: When a test fails',
      'Actions: diagnose, report',
      'Phrases: why did ci fail',
      'Scope: sulla-desktop',
      '',
      'Inspect logs first.',
    ].join('\n'));
  });
});

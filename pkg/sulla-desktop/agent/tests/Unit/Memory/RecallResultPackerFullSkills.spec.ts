// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Recall packing with synthetic candidates only; no database.
//
// Story (asked by Jonathon, Dec 16 2026, v7 removal epic, B5, PR #4059: "create a memory skills domain and migrate
// the skills there"): v7 recall sent its top 4 learned skills whole, so recall from the skills domain must too.
import { describe, expect, it } from 'vitest';

import type { IndexedMemoryEntry } from '../../../memory/multiDomainRecall/AuthorizedRecallIndex';
import type { RankedRecallCandidate } from '../../../memory/multiDomainRecall/RecallCandidateRanker';
import { RecallResultPacker } from '../../../memory/multiDomainRecall/RecallResultPacker';
import { MEMORY_DOMAINS, type MemoryDomain } from '../../../memory/multiDomainRecall/RecallTypes';

const SKILL_CHARS = 2_900;

function candidate(domain: MemoryDomain, id: string, statement: string, score: number, priority = false): RankedRecallCandidate {
  const entry: IndexedMemoryEntry = {
    record: { id, revision: 'r1', domain, statement, priority, occurredAt: '2026-12-01T00:00:00.000Z', source: { kind: 'test', id } },
    terms: new Map(), vector: null,
  };
  return { entry, score, priority };
}

/** A unique, recognisable body of exactly `length` characters (so a cut shows up as a shorter statement). */
function body(tag: string, length: number): string {
  return `${ tag } ${ 'procedure step. '.repeat(Math.ceil(length / 16)) }`.slice(0, length - 3) + 'END';
}

function ranked(skills: RankedRecallCandidate[], others: boolean): Map<MemoryDomain, RankedRecallCandidate[]> {
  const map = new Map<MemoryDomain, RankedRecallCandidate[]>(MEMORY_DOMAINS.map(domain => [domain, []]));
  map.set('skills', skills);
  if (others) {
    for (const domain of MEMORY_DOMAINS.filter(value => value !== 'skills')) {
      map.set(domain, [candidate(domain, `${ domain }-1`, body(domain, 900), 0.5), candidate(domain, `${ domain }-2`, body(domain, 900), 0.4)]);
    }
  }
  return map;
}

const skillList = (count: number, priorityFirst = false) =>
  Array.from({ length: count }, (_, index) => candidate('skills', `skill-${ index + 1 }`, body(`skill${ index + 1 }`, SKILL_CHARS), 0.9 - index * 0.05, priorityFirst && index === 0));

const statementOf = (memory: readonly { id: string; statement: string }[], id: string) => memory.find(value => value.id === id)?.statement;

describe('RecallResultPacker full-text skills lane', () => {
  // Story: the best matching skills come back whole so the agent can follow them
  // Asked: Dec 16 2026 · Source: v7 removal epic brief (B5, PR #4059)
  // Catches: top skills cut to 160/320-character excerpts, other domains losing their floor, budget overrun
  it('returns the top 4 skills whole, the 5th as an excerpt, keeps other floors, and stays in budget', () => {
    const skills = skillList(6);
    const result = new RecallResultPacker().pack(ranked(skills, true), [], 'epoch-1', 'mark-1');

    for (const id of ['skill-1', 'skill-2', 'skill-3', 'skill-4']) {
      expect(statementOf(result.memoryEvidence, id), id).toBe(skills.find(value => value.entry.record.id === id)!.entry.record.statement);
    }
    const fifth = statementOf(result.memoryEvidence, 'skill-5');
    expect(fifth).toBeDefined();
    expect(fifth!.length).toBeLessThanOrEqual(320 + 1); // excerpt (+ ellipsis), not the 2,900 whole
    expect(fifth!.length).toBeLessThan(SKILL_CHARS);

    for (const domain of MEMORY_DOMAINS.filter(value => value !== 'skills')) {
      const first = statementOf(result.memoryEvidence, `${ domain }-1`);
      expect(first, domain).toBeDefined(); // the quiet-domain floor entry is still there
      expect(first!.length, domain).toBeLessThanOrEqual(320 + 1);
    }
    expect(result.renderedCharacters).toBeLessThanOrEqual(result.renderedBudget);
    expect(result.rendered).toContain('skill4 '); // the whole 4th body is in the rendered text
    expect(result.rendered).toContain(skills[3].entry.record.statement.slice(-40));
  });

  // Story: a skill already picked as a priority match is still delivered whole
  // Asked: Dec 16 2026 · Source: v7 removal epic brief (B5, PR #4059)
  // Catches: the full-text upgrade skipping an entry already selected as a short excerpt, or duplicating it
  it('upgrades a skill selected earlier as a priority excerpt, without duplicating it', () => {
    const skills = skillList(5, true);
    const result = new RecallResultPacker().pack(ranked(skills, true), [], 'epoch-1', 'mark-1');
    expect(result.memoryEvidence.filter(value => value.id === 'skill-1')).toHaveLength(1);
    expect(statementOf(result.memoryEvidence, 'skill-1')).toBe(skills[0].entry.record.statement);
  });

  // Story: whole skills never push the recall past its size budget
  // Asked: Dec 16 2026 · Source: v7 removal epic brief (B5, PR #4059)
  // Catches: a whole skill rendered past a small budget
  it('keeps the rendered recall within a small budget and still returns what fits', () => {
    const skills = skillList(6);
    const result = new RecallResultPacker({ renderedBudget: 7_000 }).pack(ranked(skills, true), [], 'epoch-1', 'mark-1');
    expect(result.renderedCharacters).toBeLessThanOrEqual(7_000);
    expect(statementOf(result.memoryEvidence, 'skill-1')).toBe(skills[0].entry.record.statement);
    expect(result.memoryEvidence.length).toBeGreaterThan(0);
  });
});

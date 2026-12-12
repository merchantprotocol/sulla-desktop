// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import {
  V7ReplayFileSource,
  V7ReplaySourceParser,
} from '@pkg/agent/memory/v7-replay/V7ReplaySource';
import { V7ReplayReconciliationPlanner } from '@pkg/agent/memory/v7-replay/V7ReplayReconciliationPlanner';

type ExportOverrides = Partial<Record<
  'subjects' | 'episodes' | 'items' | 'evidence' | 'overviews' | 'skills' | 'gaps',
  unknown[]
>>;

const exportJson = (overrides: ExportOverrides = {}): string => JSON.stringify({
  version: 7,
  subjects: [],
  episodes: [],
  items: [],
  evidence: [],
  overviews: [],
  skills: [],
  gaps: [],
  ...overrides,
});

const parse = (contents: string) => new V7ReplaySourceParser().parse(
  new V7ReplayFileSource('synthetic-v7-export.json', contents)
);
const plan = (contents: string) => new V7ReplayReconciliationPlanner().plan(parse(contents));

describe('v7 replay source and reconciliation plan', () => {
  // Story: Jonathon can rehearse v7 migration from an immutable restore point so that raw history remains auditable and rollback-safe
  // Asked: 2026-12-11 · Source: approved multi-domain memory epic, Feature C / acceptance migration rehearsal
  // Catches: parsing that normalizes source rows, exposes mutable snapshots, or loses exact raw reconciliation evidence
  it('preserves and freezes the exact raw row alongside its digest', () => {
    const raw = '{\n  "version": 7, "subjects": [ { "slug" : "alpha", "note": "kept exactly" } ],\n' +
      '  "episodes": [], "items": [], "evidence": [], "overviews": [], "skills": [], "gaps": []\n}';
    const snapshot = parse(raw);
    const row = snapshot.rows[0];

    expect(row.rawJson).toBe('{ "slug" : "alpha", "note": "kept exactly" }');
    expect(row.rawSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.rows)).toBe(true);
    expect(Object.isFrozen(row)).toBe(true);
    expect(Object.isFrozen(row.value)).toBe(true);
    expect(() => {
      (row.value as { slug: string }).slug = 'mutated';
    }).toThrow();
  });

  // Story: Jonathon can replay v7 history deterministically so that corrections and ambiguous records reconcile to stable identities
  // Asked: 2026-12-11 · Source: approved multi-domain memory epic, Feature C / acceptance migration rehearsal
  // Catches: unstable or incomplete canonical keys, especially gap ids and composite evidence/skill keys
  it('uses stable relation-specific keys including gap ids', () => {
    const result = plan(exportJson({
      subjects: [{ slug: 'subject-a' }],
      episodes: [{ id: 11 }],
      items: [{ id: 'item-a' }],
      evidence: [{ item_id: 'item-a', episode_id: 11 }],
      overviews: [{ subject: 'subject-a', ts: 12 }],
      skills: [{ slug: 'skill-a', version_ts: 13 }],
      gaps: [{ id: 'gap-a', text: 'ambiguous but recoverable' }],
    }));

    expect(result.rows.map(row => [row.identity.relation, row.identity.fields, row.identity.values]))
      .toEqual(expect.arrayContaining([
        ['subjects', ['slug'], ['subject-a']],
        ['episodes', ['id'], ['11']],
        ['items', ['id'], ['item-a']],
        ['evidence', ['item_id', 'episode_id'], ['item-a', '11']],
        ['overviews', ['subject', 'ts'], ['subject-a', '12']],
        ['skills', ['slug', 'version_ts'], ['skill-a', '13']],
        ['gaps', ['id'], ['gap-a']],
      ]));
    expect(new Set(result.rows.map(row => row.identity.key)).size).toBe(7);
  });

  // Story: Jonathon can replay v7 migration twice without duplicating facts while conflicting history remains recoverable for review
  // Asked: 2026-12-11 · Source: approved multi-domain memory epic, Feature C / acceptance migration runs twice
  // Catches: identical duplicates being replayed twice or conflicts being silently resolved as valid rows
  it('deduplicates identical rows but quarantines every row in a conflicting key group', () => {
    const result = plan(exportJson({
      gaps: [
        { id: 'same', text: 'one' },
        { text: 'one', id: 'same' },
        { id: 'conflict', text: 'old' },
        { id: 'conflict', text: 'corrected' },
      ],
    }));

    expect(result.rows.map(row => row.identity.values)).toEqual([['same']]);
    expect(result.duplicates).toHaveLength(1);
    expect(result.duplicates[0].retainedSourceOrdinal).toBe(0);
    expect(result.quarantined.map(row => row.sourceRow.sourceOrdinal)).toEqual([2, 3]);
    expect(result.quarantined.every(row => row.reason.includes('conflicting source rows'))).toBe(true);
    expect(result.counts).toEqual({
      sourceRows: 4,
      plannedRows: 1,
      identicalDuplicates: 1,
      quarantinedRows: 2,
    });
  });

  // Story: Jonathon can account for v7 data that the export cannot contain so migration evidence does not claim silent completeness
  // Asked: 2026-12-11 · Source: approved multi-domain memory epic, Feature C / preserve provenance and ambiguous rows
  // Catches: omitted sent rows or pack ownership disappearing without explicit reconciliation accounting
  it('reports the export omissions in the reconciliation plan', () => {
    const result = plan(exportJson());

    expect(result.omissions).toEqual([
      { relation: 'sent', reason: expect.stringContaining('does not include sent rows') },
      { relation: 'packs', reason: expect.stringContaining('does not include installed pack ownership metadata') },
    ]);
    expect(Object.isFrozen(result.omissions)).toBe(true);
  });

  // Story: Jonathon can safely rehearse legacy exports so numeric rounding cannot merge distinct source identities
  // Asked: 2026-12-11 · Source: approved multi-domain memory epic, Feature C / reconcile ambiguous records
  // Catches: an unsafe JSON number being rounded and accepted as a canonical primary key
  it('quarantines unsafe numeric primary keys instead of rounding them into stable identities', () => {
    const result = plan('{"version":7,"subjects":[],"episodes":[{"id":9007199254740993}],"items":[],"evidence":[],"overviews":[],"skills":[],"gaps":[]}');

    expect(result.rows).toHaveLength(0);
    expect(result.quarantined).toHaveLength(1);
    expect(result.quarantined[0].reason).toContain('safe integer');
    expect(result.counts).toEqual({
      sourceRows: 1,
      plannedRows: 0,
      identicalDuplicates: 0,
      quarantinedRows: 1,
    });
  });

  // Story: Jonathon can trust replay rehearsal inputs so one row with duplicate identity keys cannot choose a clean contender or promote records that depend on it
  // Asked: 2026-12-11 · Source: Feature C duplicate replay identity ambiguity acceptance brief
  // Catches: JSON last-key-wins behavior promoting alpha, beta, or beta's dependency after an ambiguous row names both identities
  it('does not promote either identity contender or its dependent when a row repeats the primary key', () => {
    const contents = '{"version":7,"subjects":[' +
      '{"slug":"alpha"},' +
      '{"slug":"beta","parent":"alpha"},' +
      '{"slug":"alpha","slug":"beta"}' +
      '],"episodes":[],"items":[],"evidence":[],"overviews":[],"skills":[],"gaps":[]}';

    let result: ReturnType<typeof plan> | undefined;
    try {
      result = plan(contents);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/duplicate JSON object keys/i);
      expect((error as Error).message).not.toContain(contents);
      return;
    }

    expect(result.rows.filter(row => row.identity.relation === 'subjects')).toEqual([]);
    expect(result.quarantined.map(row => row.sourceRow.rawJson)).toEqual(expect.arrayContaining([
      '{"slug":"alpha"}',
      '{"slug":"beta","parent":"alpha"}',
      '{"slug":"alpha","slug":"beta"}',
    ]));
  });

  // Story: Jonathon can trust replay rehearsal inputs so nested duplicate decoded keys never silently replace retained source content
  // Asked: 2026-12-11 · Source: Feature C duplicate replay identity ambiguity acceptance brief
  // Catches: a nested x and escaped x pair being decoded to one key and promoting the last value while losing the exact source row
  it('quarantines nested duplicate decoded keys without promoting last-wins content', () => {
    const rawRow = '{"id":"item-a","payload":{"x":"first","\\u0078":"last"}}';
    const contents = '{"version":7,"subjects":[],"episodes":[],"items":[' + rawRow +
      '],"evidence":[],"overviews":[],"skills":[],"gaps":[]}';

    let result: ReturnType<typeof plan> | undefined;
    try {
      result = plan(contents);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/duplicate JSON object keys/i);
      expect((error as Error).message).not.toContain(rawRow);
      return;
    }

    expect(result.rows.filter(row => row.identity.relation === 'items')).toEqual([]);
    expect(result.quarantined).toHaveLength(1);
    expect(result.quarantined[0].sourceRow.rawJson).toBe(rawRow);
    expect(result.quarantined[0].reason).toMatch(/duplicate JSON object keys/i);
  });

  // Story: Jonathon can trust replay rehearsal inputs so ambiguous duplicate relation arrays cannot silently replace history
  // Asked: 2026-12-11 · Source: approved multi-domain memory epic, Feature C / immutable restore-point reconciliation
  // Catches: JSON duplicate root arrays selecting one copy while discarding the other without quarantine
  it('rejects duplicate root relation arrays', () => {
    const source = '{"version":7,"subjects":[{"slug":"first"}],"subjects":[{"slug":"second"}],"episodes":[],"items":[],"evidence":[],"overviews":[],"skills":[],"gaps":[]}';

    expect(() => parse(source)).toThrow(/duplicate.*subjects|subjects.*duplicate/i);
  });

  // Story: Jonathon can safely inspect adversarial replay rows without unbounded nesting exhausting the migration rehearsal
  // Asked: 2026-12-12 · Source: Feature C parser-only nesting guard verification brief
  // Catches: deeply nested objects or arrays bypassing the inspection bound, including a deep branch after an earlier duplicate
  it('rejects over-limit nesting with one content-free error while accepting shallow rows', () => {
    const nestObject = (depth: number): string => '{"n":'.repeat(depth) + '0' + '}'.repeat(depth);
    const nestArray = (depth: number): string => '['.repeat(depth) + '0' + ']'.repeat(depth);
    const fixedError = 'V7 replay source could not be inspected safely';
    const itemRow = (rawRow: string): string =>
      '{"version":7,"subjects":[],"episodes":[],"items":[' + rawRow +
      '],"evidence":[],"overviews":[],"skills":[],"gaps":[]}';

    const overLimitRows = [
      `{"id":"object-limit","payload":${nestObject(258)}}`,
      nestArray(258),
      `{"id":"later-limit","payload":{"x":1,"x":2},"later":${nestArray(258)}}`,
    ];
    for (const rawRow of overLimitRows) {
      let message = '';
      try {
        parse(itemRow(rawRow));
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toBe(fixedError);
      expect(message).not.toContain(rawRow);
    }

    const shallow = parse(itemRow('{"id":"shallow","payload":{"nested":[1,{"ok":true}]}}'));
    expect(shallow.rows).toHaveLength(1);
    expect(shallow.rows[0].parseIssue).toBeUndefined();
    expect((shallow.rows[0].value as { id: string }).id).toBe('shallow');
  });

  // Story: Jonathon can inspect replay failures without private source records leaking into logs or error reports
  // Asked: 2026-12-11 · Source: approved multi-domain memory epic privacy constraint
  // Catches: malformed source text or private row values being copied into parser errors
  it('does not include private source text in parse errors', () => {
    const privateMarker = 'PRIVATE_SOURCE_TEXT_DO_NOT_LOG';
    const malformed = `{"version":7,"subjects":[{"slug":"${privateMarker}"}],`;

    let message = '';
    try {
      parse(malformed);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toBe('');
    expect(message).not.toContain(privateMarker);
    expect(message).not.toContain(malformed);
  });
});

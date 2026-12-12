// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { V7OfflineReplayService } from '@pkg/agent/memory/v7-replay/V7OfflineReplayService';
import { V7ReplayPlanValidator } from '@pkg/agent/memory/v7-replay/V7ReplayPlanValidator';
import { V7ReplayReconciliationPlanner, type V7ReplayPlanRow, type V7ReplayQuarantine } from '@pkg/agent/memory/v7-replay/V7ReplayReconciliationPlanner';
import { V7ReplayFileSource, V7ReplaySourceParser, type V7ReplayRawRow } from '@pkg/agent/memory/v7-replay/V7ReplaySource';
import type {
  V7ReplayReport,
  V7ReplaySink,
  V7ReplaySourceMetadata,
  V7ReplayStoredRun,
  V7ReplayTransaction,
} from '@pkg/agent/memory/v7-replay/V7ReplaySink';

type StoredRow = { hash: string; ownedHash?: string; value: unknown; owner?: string; eligible: boolean };
type State = {
  runs: V7ReplayStoredRun[];
  rows: Map<string, StoredRow>;
  sourceRows: V7ReplayRawRow[];
  quarantines: V7ReplayQuarantine[];
  gapTokens: string[];
};

const cloneState = (state: State): State => ({
  runs: structuredClone(state.runs),
  rows: new Map([...state.rows].map(([key, value]) => [key, structuredClone(value)])),
  sourceRows: structuredClone(state.sourceRows),
  quarantines: structuredClone(state.quarantines),
  gapTokens: [...state.gapTokens],
});

class SyntheticReplaySink implements V7ReplaySink {
  state: State = { runs: [], rows: new Map(), sourceRows: [], quarantines: [], gapTokens: [] };
  failInsertAt?: number;
  private insertCount = 0;

  async withSourceTransaction<T>(_sourceSha256: string, operation: (tx: V7ReplayTransaction) => Promise<T>): Promise<T> {
    const draft = cloneState(this.state);
    this.insertCount = 0;
    const tx: V7ReplayTransaction = {
      latestRun: async (digest) => [...draft.runs].reverse().find(run => run.report?.sourceSha256 === digest),
      createRun: async (_metadata: V7ReplaySourceMetadata) => {
        const replayId = `replay-${draft.runs.length + 1}`;
        draft.runs.push({ replayId, state: 'incomplete' });
        return replayId;
      },
      inspectCanonicalRows: async (rows) => new Map(rows.flatMap(row => {
        const stored = draft.rows.get(row.identity.key);
        return stored?.eligible ? [[row.identity.key, stored.hash] as const] : [];
      })),
      recordSourceRow: async (_replayId, row) => { draft.sourceRows.push(structuredClone(row)); },
      insertIfAbsent: async (replayId, row) => {
        this.insertCount++;
        if (this.failInsertAt === this.insertCount) throw new Error('synthetic transaction failure');
        const existing = draft.rows.get(row.identity.key);
        if (existing?.eligible) return existing.hash === row.valueSha256 ? 'already_present' : 'conflict';
        draft.rows.set(row.identity.key, { hash: row.valueSha256, ownedHash: row.valueSha256, value: structuredClone(row.sourceRow.value), owner: replayId, eligible: true });
        return 'inserted';
      },
      quarantine: async (_replayId, row) => { draft.quarantines.push(structuredClone(row)); },
      recordGapId: async (_replayId, row) => { if (row.gapIdToken) draft.gapTokens.push(row.gapIdToken); },
      completeRun: async (replayId, report) => {
        const index = draft.runs.findIndex(run => run.replayId === replayId);
        draft.runs[index] = { replayId, state: 'completed', report: structuredClone(report) };
      },
      replayOwnedRows: async (replayId) => [...draft.rows.entries()].flatMap(([key, row]) => row.owner === replayId
        ? [{ identity: { key } as V7ReplayPlanRow['identity'], valueSha256: row.ownedHash! }]
        : []),
      rollbackOwnedRow: async (replayId, row) => {
        const stored = draft.rows.get(row.identity.key);
        if (!stored?.eligible) return 'already_absent';
        if (stored.owner !== replayId || stored.hash !== row.valueSha256) return 'changed_or_writer_owned';
        stored.eligible = false;
        return 'made_ineligible';
      },
      completeRollback: async (replayId, report) => {
        const index = draft.runs.findIndex(run => run.replayId === replayId);
        draft.runs[index] = { replayId, state: 'rolled_back', report: structuredClone(report) };
      },
    };
    const result = await operation(tx);
    this.state = draft;
    return result;
  }

  seedIndependent(key: string, hash: string, value: unknown): void {
    this.state.rows.set(key, { hash, value, owner: 'writer-run', eligible: true });
  }
}

const sourceJson = (overrides: Record<string, unknown[]> = {}): string => JSON.stringify({
  version: 7,
  subjects: [], episodes: [], items: [], evidence: [], overviews: [], skills: [], gaps: [],
  ...overrides,
});
const subject = (slug: string, extra: Record<string, unknown> = {}) => ({
  slug, name: slug, kind: 'project', aliases: [], parent: null, overview: null, status: null, ...extra,
});
const item = (id: string, extra: Record<string, unknown> = {}) => ({
  id, kind: 'conclusion', ptype: null, text: id, why: null, scope: [], origin: 'user_stated', ts: 1,
  supersedes: null, superseded_by: null, always_on: false, skill_slug: null, worker: null, ...extra,
});
const episode = (id: string) => ({
  id, ts: 1, source: 'user', text: id, keys: [], refs: [], conversation_id: null, sentiment: null, worker: null,
});
const source = (contents: string) => new V7ReplayFileSource('synthetic-v7-export.json', contents);
const service = (sink: SyntheticReplaySink) => new V7OfflineReplayService(
  new V7ReplaySourceParser(), new V7ReplayReconciliationPlanner(), new V7ReplayPlanValidator(), sink
);

const key = (relation: string, ...parts: string[]) => JSON.stringify([relation, ...parts]);

describe('V7OfflineReplayService with an injected transactional sink', () => {
  // Story: Jonathon can replay the same v7 restore point twice without duplicate writes while exact source records, gaps, quarantine, links, and corrections remain auditable
  // Asked: 2026-12-11 · Source: frozen Feature C replay acceptance brief
  // Catches: a second replay writing again, normalized source evidence replacing original rows, or relationship/correction fields disappearing
  it('commits one replay generation and returns its durable result on the second replay', async () => {
    const sink = new SyntheticReplaySink();
    const replay = service(sink);
    const contents = sourceJson({
      subjects: [subject('root'), subject('child', { parent: 'root' })],
      episodes: [episode('episode-9')],
      items: [item('old'), item('corrected', { supersedes: 'old' })],
      evidence: [{ item_id: 'corrected', episode_id: 'episode-9', role: 'origin', quote: 'exact evidence' }],
      gaps: [{ id: 17, note: 'retained gap' }, { id: 18, note: 'a' }, { id: 18, note: 'b' }],
    });

    const first = await replay.replay(source(contents));
    const afterFirst = cloneState(sink.state);
    const second = await replay.replay(source(contents));

    expect(first.alreadyApplied).toBe(false);
    expect(second).toEqual({ ...first, alreadyApplied: true });
    expect(sink.state).toEqual(afterFirst);
    expect(sink.state.runs).toHaveLength(1);
    expect(sink.state.sourceRows).toHaveLength(9);
    expect(sink.state.sourceRows.map(row => row.rawJson)).toContainEqual(expect.stringContaining('\"id\":\"corrected\"'));
    expect(sink.state.gapTokens).toEqual(['17', '18', '18']);
    expect(sink.state.quarantines.map(row => row.sourceRow.rawJson)).toEqual([
      '{"id":18,"note":"a"}',
      '{"id":18,"note":"b"}',
    ]);
    expect(sink.state.rows.get(key('subjects', 'child'))?.value).toMatchObject({ parent: 'root' });
    expect(sink.state.rows.get(key('items', 'corrected'))?.value).toMatchObject({ supersedes: 'old' });
  });

  // Story: Jonathon can rehearse v7 replay atomically so a failed transaction does not expose partial migration data
  // Asked: 2026-12-11 · Source: frozen Feature C replay acceptance brief
  // Catches: a mid-replay failure leaving a run, canonical row, raw record, gap, or quarantine visible
  it('does not expose staged replay state when the source transaction fails', async () => {
    const sink = new SyntheticReplaySink();
    sink.failInsertAt = 2;

    await expect(service(sink).replay(source(sourceJson({ subjects: [subject('one'), subject('two')] }))))
      .rejects.toThrow('synthetic transaction failure');

    expect(sink.state).toEqual({ runs: [], rows: new Map(), sourceRows: [], quarantines: [], gapTokens: [] });
  });

  // Story: Jonathon can roll back a replay without deleting changed rows or rows owned by an independent writer
  // Asked: 2026-12-11 · Source: frozen Feature C replay rollback acceptance brief
  // Catches: rollback making changed or independently-owned canonical rows ineligible, or touching unrelated writer rows
  it('makes only unchanged replay-owned rows ineligible during rollback', async () => {
    const sink = new SyntheticReplaySink();
    const replay = service(sink);
    const unrelatedKey = key('subjects', 'writer-only');
    sink.seedIndependent(unrelatedKey, 'writer-hash', { slug: 'writer-only' });
    const report = await replay.replay(source(sourceJson({ subjects: [subject('unchanged'), subject('changed'), subject('reowned')] })));

    const changed = sink.state.rows.get(key('subjects', 'changed'))!;
    changed.hash = 'changed-after-replay';
    const reowned = sink.state.rows.get(key('subjects', 'reowned'))!;
    reowned.owner = 'writer-run';
    const rollback = await replay.rollback(report.sourceSha256);

    expect(rollback).toMatchObject({ rowsMadeIneligible: 1, rowsPreservedAsChangedOrWriterOwned: 2, rowsAlreadyAbsent: 0 });
    expect(sink.state.rows.get(key('subjects', 'unchanged'))?.eligible).toBe(false);
    expect(sink.state.rows.get(key('subjects', 'changed'))?.eligible).toBe(true);
    expect(sink.state.rows.get(key('subjects', 'reowned'))?.eligible).toBe(true);
    expect(sink.state.rows.get(unrelatedKey)).toEqual({ hash: 'writer-hash', value: { slug: 'writer-only' }, owner: 'writer-run', eligible: true });
  });
});

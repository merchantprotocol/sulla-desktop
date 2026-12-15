// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import type {
  MultiDomainObservationDomain,
  MultiDomainObservationListInput,
  MultiDomainObservationRecord,
} from '../../../memory/MultiDomainObservationContracts';
import { MultiDomainRecallEngine } from '../../../memory/multiDomainRecall/MultiDomainRecallEngine';
import {
  MultiDomainObservationRecallSource,
  type MultiDomainRecallPriorityPolicy,
} from '../../../memory/multiDomainRecall/MultiDomainObservationRecallSource';
import type { RecallEmbedder } from '../../../memory/multiDomainRecall/RecallTypes';

const SCOPE = { subjectId: 'synthetic-subject', agentId: 'synthetic-agent', authEpoch: 'synthetic-epoch-1' };

class SyntheticRows {
  private sequence = 0;
  readonly rows: MultiDomainObservationRecord[] = [];

  add(domain: MultiDomainObservationDomain, content: string, overrides: Partial<MultiDomainObservationRecord> = {}): MultiDomainObservationRecord {
    this.sequence++;
    const suffix = String(this.sequence).padStart(12, '0');
    const record: MultiDomainObservationRecord = {
      observationId: `00000000-0000-4000-8000-${ suffix }`,
      revisionId: `10000000-0000-4000-8000-${ suffix }`,
      revisionNumber: 1,
      isCurrent: true,
      domain,
      scope: 'global',
      status: 'active',
      content,
      level: 'fact',
      basis: null,
      provenance: {
        sourceThreadId: 'synthetic-thread', sourceConversationId: 'synthetic-conversation-1',
        fromSeq: '1', toSeq: '2', evidence: 'synthetic evidence',
      },
      evidenceCount: 1,
      supersedesRevisionId: null,
      writtenBy: 'synthetic-writer',
      createdAt: new Date(Date.UTC(2026, 10, 1, 0, this.sequence)).toISOString(),
      ...overrides,
    };
    this.rows.push(record);
    return record;
  }

  /** Mirrors a supersede: the old revision stops being current and a new one takes its place. */
  supersede(record: MultiDomainObservationRecord, content: string): MultiDomainObservationRecord {
    const index = this.rows.indexOf(record);
    this.rows[index] = { ...record, isCurrent: false };
    return this.add(record.domain, content, {
      observationId: record.observationId, revisionNumber: record.revisionNumber + 1, supersedesRevisionId: record.revisionId,
    });
  }
}

/** Read-only reader that records every call; returns rows like the read repository's list query. */
class RecordingReader {
  readonly calls: MultiDomainObservationListInput[] = [];

  constructor(private readonly store: SyntheticRows, private readonly filterLikeSql = true) {}

  async list(input: MultiDomainObservationListInput): Promise<MultiDomainObservationRecord[]> {
    this.calls.push(input);
    return this.store.rows
      .filter(row => !this.filterLikeSql || (input.domains.includes(row.domain) && row.isCurrent && (input.includeArchived || row.status === 'active')))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(input.offset, input.offset + input.limit);
  }
}

class LexicalOnlyEmbedder implements RecallEmbedder {
  readonly modelVersion = 'synthetic-lexical';

  embed(): ArrayLike<number> {
    return [1];
  }
}

class ContentPriority implements MultiDomainRecallPriorityPolicy {
  isPriority(record: MultiDomainObservationRecord): boolean {
    return record.content.startsWith('URGENT');
  }
}

function engineFor(source: MultiDomainObservationRecallSource): MultiDomainRecallEngine {
  return new MultiDomainRecallEngine(source, SCOPE, new LexicalOnlyEmbedder(), null, { renderedBudget: 8_000 });
}

describe('MultiDomainObservationRecallSource', () => {
  // risk: data accuracy — each of the eight domains must be read as its own partition of current, active rows.
  it('reads each of the eight domains separately, current active rows only', async () => {
    const store = new SyntheticRows();
    store.add('human', 'The synthetic user prefers teal dashboards.');
    store.add('skills', 'Rotate the synthetic webhook secret in three steps.');
    const reader = new RecordingReader(store);

    const snapshot = await new MultiDomainObservationRecallSource(reader).snapshot(SCOPE);

    expect(reader.calls.map(call => call.domains)).toEqual([
      ['agent'], ['business'], ['environment'], ['human'], ['observation'], ['projects'], ['skills'], ['world'],
    ]);
    expect(reader.calls.every(call => call.includeArchived === false && call.offset === 0 && call.limit === 257)).toBe(true);
    expect(snapshot.rows.map(row => [row.domain, row.statement])).toEqual([
      ['human', 'The synthetic user prefers teal dashboards.'],
      ['skills', 'Rotate the synthetic webhook secret in three steps.'],
    ]);
  });

  // risk: stale memory — archived, superseded or misfiled rows must never reach recall even if a reader returns them.
  it('drops archived, superseded and wrong-domain rows a reader hands back', async () => {
    const store = new SyntheticRows();
    const kept = store.add('world', 'Synthetic Brindle has a teal river.');
    store.add('world', 'Synthetic Brindle once had a blue river.', { status: 'archived' });
    store.add('world', 'Synthetic Brindle had a green river.', { isCurrent: false });
    const unfiltered = new RecordingReader(store, false);

    const snapshot = await new MultiDomainObservationRecallSource(unfiltered).snapshot(SCOPE);

    expect(snapshot.rows.map(row => row.revision)).toEqual([kept.revisionId]);
  });

  // risk: stale memory — after a supersede, recall must return the new revision, not the corrected one.
  it('returns the current revision after a correction is written between recalls', async () => {
    const store = new SyntheticRows();
    const original = store.add('human', 'The synthetic standup is at nine.');
    const engine = engineFor(new MultiDomainObservationRecallSource(new RecordingReader(store)));

    const before = await engine.retrieve('synthetic standup');
    const corrected = store.supersede(original, 'The synthetic standup moved to ten thirty.');
    const after = await engine.retrieve('synthetic standup');

    expect(before.memoryEvidence.map(item => item.revision)).toEqual([original.revisionId]);
    expect(after.status).toBe('ready');
    expect(after.memoryEvidence.map(item => item.revision)).toEqual([corrected.revisionId]);
    expect(after.rendered).not.toContain('at nine');
  });

  // risk: stale memory — revalidation must deny a revision that is no longer current.
  it('revalidates only revisions that are still current in the same epoch', async () => {
    const store = new SyntheticRows();
    const live = store.add('projects', 'Synthetic project Ironfern renamed its checkout service.');
    const old = store.add('projects', 'Synthetic project Bluegill ships on Friday.');
    const source = new MultiDomainObservationRecallSource(new RecordingReader(store));
    const { epoch } = await source.snapshot(SCOPE);
    store.supersede(old, 'Synthetic project Bluegill ships on Monday.');

    const current = await source.current(SCOPE, { epoch, revisions: [
      { id: live.observationId, revision: live.revisionId },
      { id: old.observationId, revision: old.revisionId },
    ] });
    const otherEpoch = await source.current({ ...SCOPE, authEpoch: 'synthetic-epoch-2' }, { epoch, revisions: [
      { id: live.observationId, revision: live.revisionId },
    ] });

    expect(current.revisions).toEqual([{ id: live.observationId, revision: live.revisionId }]);
    expect(otherEpoch.revisions).toEqual([]);
  });

  // risk: data accuracy — a busy domain must not crowd a quiet domain's only match out of the packed result.
  it('keeps a quiet domain floor when a busy domain has many matches', async () => {
    const store = new SyntheticRows();
    for (let index = 0; index < 120; index++) store.add('projects', `Synthetic deploy schedule note number ${ index } for the release.`);
    const quiet = store.add('skills', 'Deploy schedule checklist: freeze merges, then deploy.');
    const engine = new MultiDomainRecallEngine(new MultiDomainObservationRecallSource(new RecordingReader(store)), SCOPE,
      new LexicalOnlyEmbedder(), null, { renderedBudget: 2_000 });

    const result = await engine.retrieve('deploy schedule checklist');

    expect(result.status).toBe('ready');
    expect(result.renderedCharacters).toBeLessThanOrEqual(2_000);
    expect(result.memoryEvidence.map(item => item.id)).toContain(quiet.observationId);
  });

  // risk: availability — a domain larger than the index window must be windowed, not make all recall unavailable.
  it('windows an oversized domain to the newest 256 rows and stays ready', async () => {
    const store = new SyntheticRows();
    for (let index = 0; index < 300; index++) store.add('agent', `Synthetic agent habit number ${ index }.`);
    const newest = store.add('agent', 'Synthetic agent habit: attach the rollback command.');
    const source = new MultiDomainObservationRecallSource(new RecordingReader(store));

    const result = await engineFor(source).retrieve('rollback command');

    expect(result.status).toBe('ready');
    expect(source.windowedDomains).toEqual(['agent']);
    expect((await source.snapshot(SCOPE)).rows).toHaveLength(256);
    expect(result.memoryEvidence.map(item => item.id)).toContain(newest.observationId);
  });

  // risk: data accuracy — with no stored priority signal nothing may claim the priority lane; a policy can opt rows in.
  it('marks nothing priority by default and honours an injected priority policy', async () => {
    const store = new SyntheticRows();
    store.add('observation', 'URGENT synthetic reminder about the invoice run.');
    store.add('observation', 'Routine synthetic note about the invoice run.');

    const plain = await new MultiDomainObservationRecallSource(new RecordingReader(store)).snapshot(SCOPE);
    const withPolicy = await new MultiDomainObservationRecallSource(new RecordingReader(store), new ContentPriority()).snapshot(SCOPE);

    expect(plain.rows.map(row => row.priority)).toEqual([false, false]);
    expect(withPolicy.rows.map(row => [row.statement.startsWith('URGENT'), row.priority])).toEqual([[false, false], [true, true]]);
  });

  // risk: stale memory — unchanged storage keeps the index; any write forces a rebuild from a fresh snapshot.
  it('reports no change when nothing was written and a reset after a write', async () => {
    const store = new SyntheticRows();
    store.add('business', 'Synthetic Harrowgate Kites closes its books on day three.');
    const source = new MultiDomainObservationRecallSource(new RecordingReader(store));
    const snapshot = await source.snapshot(SCOPE);

    const unchanged = await source.changes(SCOPE, { epoch: snapshot.epoch, after: snapshot.watermark });
    store.add('business', 'Synthetic Harrowgate Kites invoices in euros.');
    const changed = await source.changes(SCOPE, { epoch: snapshot.epoch, after: snapshot.watermark });

    expect(unchanged).toEqual({ epoch: snapshot.epoch, from: snapshot.watermark, to: snapshot.watermark, changes: [] });
    expect(changed.resetRequired).toBe(true);
    expect(changed.to).not.toBe(snapshot.watermark);
  });

  // risk: availability — a cancelled request must stop reading instead of returning a partial snapshot.
  it('stops reading when the request is cancelled', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(new MultiDomainObservationRecallSource(new RecordingReader(new SyntheticRows())).snapshot(SCOPE, controller.signal))
      .rejects.toThrow('cancelled');
  });
});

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
import { MultiDomainObservationRecall } from '../../../memory/multiDomainRecall/MultiDomainObservationRecall';
import { MultiDomainObservationRecallFactory } from '../../../memory/multiDomainRecall/MultiDomainObservationRecallFactory';
import {
  MultiDomainObservationRecallSource,
  type MultiDomainRecallPriorityPolicy,
} from '../../../memory/multiDomainRecall/MultiDomainObservationRecallSource';
import { MultiDomainObservationRecallProvider } from '../../../app/Providers/MultiDomainObservationRecallProvider';
import { MemoryDomainCatalog } from '../../../memory/writerInbox/MemoryDomainCatalog';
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

/** Deterministic bag-of-words vectors; counts calls so tests can see whether the index kept its vectors. */
class CountingEmbedder implements RecallEmbedder {
  readonly modelVersion = 'synthetic-dense';
  calls = 0;

  embed(text: string): ArrayLike<number> {
    this.calls++;
    const vector = new Array(16).fill(0.01);
    for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) vector[word.length % 16] += 1;
    return vector;
  }
}

class PausingQueryEmbedder implements RecallEmbedder {
  readonly modelVersion = 'synthetic-pausing';
  private readonly vectors = new CountingEmbedder();
  private signalQueryStarted!: () => void;
  private releaseQuery!: () => void;
  private readonly queryStarted: Promise<void>;
  private readonly queryGate: Promise<void>;

  constructor(private readonly pausedQuery: string) {
    this.queryStarted = new Promise<void>(resolve => { this.signalQueryStarted = resolve; });
    this.queryGate = new Promise<void>(resolve => { this.releaseQuery = resolve; });
  }

  async embed(text: string): Promise<ArrayLike<number>> {
    if (text === this.pausedQuery) {
      this.signalQueryStarted();
      await this.queryGate;
    }
    return this.vectors.embed(text);
  }

  waitUntilQueryStarts(): Promise<void> {
    return this.queryStarted;
  }

  resumeQuery(): void {
    this.releaseQuery();
  }
}

function recallFor(store: SyntheticRows, embedder: RecallEmbedder = new LexicalOnlyEmbedder()) {
  const reader = new RecordingReader(store);
  const source = new MultiDomainObservationRecallSource(reader);
  const engine = new MultiDomainRecallEngine(source, SCOPE, embedder, null, { renderedBudget: 8_000 });
  return { reader, source, recall: new MultiDomainObservationRecall(engine, source) };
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

  // risk: stale memory — a revision superseded during retrieval must fail final revalidation.
  it('rejects a revision superseded while query embedding is paused', async () => {
    const store = new SyntheticRows();
    const original = store.add('human', 'The synthetic standup is at nine.');
    const source = new MultiDomainObservationRecallSource(new RecordingReader(store));
    const embedder = new PausingQueryEmbedder('synthetic standup');
    const engine = new MultiDomainRecallEngine(source, SCOPE, embedder, null, { renderedBudget: 8_000 });
    const recall = new MultiDomainObservationRecall(engine, source);
    expect(await recall.prewarmDense(16)).toBe(1);

    const retrieval = recall.retrieve('synthetic standup');
    await embedder.waitUntilQueryStarts();
    store.supersede(original, 'The synthetic standup moved to ten thirty.');
    embedder.resumeQuery();

    const result = await retrieval;

    expect(result.status).toBe('unavailable');
    expect(result.memoryEvidence).toEqual([]);
    expect(result.rendered).not.toContain('at nine');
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

  // risk: data accuracy — a domain larger than the window is windowed (not unavailable) and the caller is told.
  it('windows an oversized domain to the newest 256 rows, stays ready and reports it on the result', async () => {
    const store = new SyntheticRows();
    for (let index = 0; index < 300; index++) store.add('agent', `Synthetic agent habit number ${ index }.`);
    const newest = store.add('agent', 'Synthetic agent habit: attach the rollback command.');
    const { source, recall } = recallFor(store);

    const result = await recall.retrieve('rollback command');

    expect(result.status).toBe('ready');
    expect(result.windowedDomains).toEqual(['agent']);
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

  // risk: availability — a write in one domain must not reset recall for the other seven.
  it('sends only an upsert for a write in an unrelated domain', async () => {
    const store = new SyntheticRows();
    store.add('human', 'The synthetic user prefers teal dashboards.');
    const source = new MultiDomainObservationRecallSource(new RecordingReader(store));
    const snapshot = await source.snapshot(SCOPE);

    const unchanged = await source.changes(SCOPE, { epoch: snapshot.epoch, after: snapshot.watermark });
    const written = store.add('world', 'Synthetic Brindle has a teal river.');
    const page = await source.changes(SCOPE, { epoch: snapshot.epoch, after: snapshot.watermark });

    expect(unchanged).toEqual({ epoch: snapshot.epoch, from: snapshot.watermark, to: snapshot.watermark, changes: [] });
    expect(page.resetRequired).toBeUndefined();
    expect(page.changes.map(change => [change.kind, change.kind === 'upsert' ? change.row.revision : change.id]))
      .toEqual([['upsert', written.revisionId]]);
    expect(source.domainChanges.get('human')).toBe('unchanged');
    expect(source.domainChanges.get('world')).toBe('append');
  });

  // risk: availability — appending to a domain is incremental; nothing already indexed is removed.
  it('treats an append in the same domain as upserts only', async () => {
    const store = new SyntheticRows();
    store.add('projects', 'Synthetic project Ironfern renamed its checkout service.');
    const source = new MultiDomainObservationRecallSource(new RecordingReader(store));
    const snapshot = await source.snapshot(SCOPE);
    const first = store.add('projects', 'Synthetic project Bluegill ships on Friday.');
    const second = store.add('projects', 'Synthetic project Saltmarsh launches in March.');

    const page = await source.changes(SCOPE, { epoch: snapshot.epoch, after: snapshot.watermark });

    expect(page.resetRequired).toBeUndefined();
    expect(page.changes.map(change => change.kind === 'upsert' ? change.row.revision : `remove ${ change.id }`))
      .toEqual([second.revisionId, first.revisionId]);
    expect(source.domainChanges.get('projects')).toBe('append');
  });

  // risk: stale memory — a supersede must replace the old revision, touching only its own domain.
  it('resets only the superseded row\'s domain', async () => {
    const store = new SyntheticRows();
    const human = store.add('human', 'The synthetic standup is at nine.');
    const project = store.add('projects', 'Synthetic project Bluegill ships on Friday.');
    store.add('projects', 'Synthetic project Ironfern renamed its checkout service.');
    const source = new MultiDomainObservationRecallSource(new RecordingReader(store));
    const snapshot = await source.snapshot(SCOPE);
    const corrected = store.supersede(project, 'Synthetic project Bluegill ships on Monday.');

    const page = await source.changes(SCOPE, { epoch: snapshot.epoch, after: snapshot.watermark });

    expect(page.resetRequired).toBeUndefined();
    expect(page.changes.map(change => change.kind === 'upsert' ? ['upsert', change.row.domain, change.row.revision] : ['remove', change.id, change.revision]))
      .toEqual([['remove', project.observationId, project.revisionId], ['upsert', 'projects', corrected.revisionId]]);
    expect(page.changes.some(change => change.kind === 'remove' && change.id === human.observationId)).toBe(false);
    expect(source.domainChanges.get('projects')).toBe('reset');
    expect(source.domainChanges.get('human')).toBe('unchanged');
  });

  // risk: stale memory — a row pushed out of the window or archived is removed from that domain only.
  it('removes rows that leave the window or are archived', async () => {
    const store = new SyntheticRows();
    const oldest = store.add('agent', 'Synthetic agent habit number zero.');
    for (let index = 1; index < 256; index++) store.add('agent', `Synthetic agent habit number ${ index }.`);
    const archived = store.add('business', 'Synthetic Harrowgate Kites invoices in euros.');
    const source = new MultiDomainObservationRecallSource(new RecordingReader(store));
    const snapshot = await source.snapshot(SCOPE);
    const newest = store.add('agent', 'Synthetic agent habit: attach the rollback command.');
    store.rows[store.rows.indexOf(archived)] = { ...archived, status: 'archived' };

    const page = await source.changes(SCOPE, { epoch: snapshot.epoch, after: snapshot.watermark });

    expect(page.changes.map(change => change.kind === 'upsert' ? `upsert ${ change.row.id }` : `remove ${ change.id }`)).toEqual([
      `remove ${ oldest.observationId }`, `upsert ${ newest.observationId }`, `remove ${ archived.observationId }`,
    ]);
    expect(source.domainChanges.get('agent')).toBe('reset');
    expect(source.domainChanges.get('business')).toBe('reset');
    expect(source.windowedDomains).toEqual(['agent']);
  });

  // risk: availability — the index keeps its dense vectors across a write in another domain (no full rebuild).
  it('keeps indexed vectors when an unrelated domain is written', async () => {
    const store = new SyntheticRows();
    for (let index = 0; index < 5; index++) store.add('human', `Synthetic human preference number ${ index }.`);
    const embedder = new CountingEmbedder();
    const { recall } = recallFor(store, embedder);
    expect(await recall.prewarmDense(16)).toBe(5);
    store.add('world', 'Synthetic Brindle has a teal river.');

    const result = await recall.retrieve('synthetic human preference');
    const callsAfterRetrieve = embedder.calls;
    const rewarmed = await recall.prewarmDense(16);

    expect(result.status).toBe('ready');
    expect(rewarmed).toBe(1);
    expect(embedder.calls - callsAfterRetrieve).toBe(1);
  });

  // risk: stale memory — sync shares one read, but final revalidation always observes fresh storage.
  it('shares sync reads and freshly revalidates only candidate domains', async () => {
    const store = new SyntheticRows();
    store.add('human', 'The synthetic standup is at nine.');
    const { reader, recall } = recallFor(store);

    await recall.retrieve('synthetic standup');
    const firstRequest = reader.calls.length;
    store.add('human', 'The synthetic standup notes go to the wiki.');
    const second = await recall.retrieve('synthetic standup');

    expect(firstRequest).toBe(9);
    expect(reader.calls.length).toBe(18);
    expect(second.memoryEvidence).toHaveLength(2);
  });

  // risk: availability — a cancelled request must stop reading instead of returning a partial snapshot.
  it('stops reading when the request is cancelled', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(new MultiDomainObservationRecallSource(new RecordingReader(new SyntheticRows())).snapshot(SCOPE, controller.signal))
      .rejects.toThrow('cancelled');
  });
});

describe('MultiDomainObservationRecallProvider', () => {
  // risk: data accuracy — the production provider must wire all eight partitions and honor the caller's shared prompt budget.
  it('recalls synthetic evidence from all eight domains within the remaining brain budget', async () => {
    const store = new SyntheticRows();
    for (const domain of MemoryDomainCatalog.ALL) store.add(domain, `A synthetic durable fact applies to the shared project ${ domain }.`);
    const provider = new MultiDomainObservationRecallProvider(new MultiDomainObservationRecallFactory(new RecordingReader(store)));

    const result = await provider.retrieve('synthetic durable fact shared project', 4_000);

    expect(result.status).toBe('ready');
    expect(result.renderedBudget).toBe(4_000);
    expect(result.renderedCharacters).toBeLessThanOrEqual(4_000);
    expect(new Set(result.memoryEvidence.map(item => item.domain))).toEqual(new Set(MemoryDomainCatalog.ALL));
  });

  // risk: prompt budget — dynamic packing must not exceed the space left after v7 context is reserved.
  it('applies a per-request rendering budget without rebuilding the provider', async () => {
    const store = new SyntheticRows();
    store.add('projects', 'Synthetic project Alder has a durable release checklist.');
    const provider = new MultiDomainObservationRecallProvider(new MultiDomainObservationRecallFactory(new RecordingReader(store)));

    const first = await provider.retrieve('synthetic durable release checklist', 1_000);
    const second = await provider.retrieve('synthetic durable release checklist', 700);

    expect(first.renderedBudget).toBe(1_000);
    expect(second.renderedBudget).toBe(700);
    expect(second.renderedCharacters).toBeLessThanOrEqual(700);
    expect(second.memoryEvidence.map(item => item.domain)).toEqual(['projects']);
  });
});

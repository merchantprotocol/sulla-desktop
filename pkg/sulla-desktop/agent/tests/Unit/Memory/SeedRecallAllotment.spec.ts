// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: "seed knowledge must still be recalled" — asked by Jonathon, Dec 16 2026 (v7 code removal epic,
// ACCEPTANCE-v7-code-removal.md; B3 seed/pack rows get their own recall allotment).
// Fails if: live writer rows push seeded environment rows out of the recall snapshot, archiving a seeded row
// stops producing exactly one remove, the installer cap stops holding, or a live row is treated as installer.

import { describe, expect, it } from 'vitest';

import type {
  MultiDomainObservationInstallerListInput,
  MultiDomainObservationListInput,
  MultiDomainObservationRecord,
} from '../../../memory/MultiDomainObservationContracts';
import { MultiDomainObservationRecallSource } from '../../../memory/multiDomainRecall/MultiDomainObservationRecallSource';
import { RecallCapacity } from '../../../memory/multiDomainRecall/RecallTypes';

const SCOPE = { subjectId: 'synthetic-subject', agentId: 'synthetic-agent', authEpoch: 'synthetic-epoch-1' };

interface StoredRow {
  record: MultiDomainObservationRecord;
  installer: boolean;
}

class Store {
  private sequence = 0;
  readonly rows: StoredRow[] = [];

  add(content: string, installer: boolean, domain: MultiDomainObservationRecord['domain'] = 'environment'): MultiDomainObservationRecord {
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
      provenance: { sourceThreadId: installer ? `seeded:${ suffix }` : 'synthetic-thread', sourceConversationId: 'synthetic-conversation-1', fromSeq: '1', toSeq: '2', evidence: 'synthetic evidence' },
      evidenceCount: 1,
      supersedesRevisionId: null,
      writtenBy: installer ? 'memory-seed' : 'synthetic-writer',
      createdAt: new Date(Date.UTC(2026, 10, 1) + this.sequence * 1000).toISOString(),
    };
    this.rows.push({ record, installer });
    return record;
  }

  archive(record: MultiDomainObservationRecord): void {
    const row = this.rows.find(candidate => candidate.record === record)!;
    row.record = { ...record, status: 'archived' };
  }
}

/** Mirrors the read repository: live list excludes installer rows only when asked; installer list is newest-first and capped. */
class Reader {
  readonly listCalls: MultiDomainObservationListInput[] = [];

  constructor(private readonly store: Store) {}

  async list(input: MultiDomainObservationListInput): Promise<MultiDomainObservationRecord[]> {
    this.listCalls.push(input);
    return this.store.rows
      .filter(row => input.domains.includes(row.record.domain) && row.record.status === 'active' && !(input.excludeInstallerRows && row.installer))
      .map(row => row.record)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(input.offset, input.offset + input.limit);
  }

  async listInstallerAuthored(input: MultiDomainObservationInstallerListInput): Promise<MultiDomainObservationRecord[]> {
    return this.store.rows
      .filter(row => row.installer && row.record.status === 'active' && input.domains.includes(row.record.domain))
      .map(row => row.record)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, input.limit);
  }
}

function setup() {
  const store = new Store();
  const reader = new Reader(store);
  return { store, reader, source: new MultiDomainObservationRecallSource(reader) };
}

describe('seed rows keep their own recall allotment', () => {
  it('keeps every seeded environment row after 300 newer live rows', async () => {
    const { store, source } = setup();
    const seeded = Array.from({ length: 5 }, (_, index) => store.add(`seeded environment fact ${ index }`, true));
    const liveRecords = Array.from({ length: 300 }, (_, index) => store.add(`live environment note ${ index }`, false));

    const snapshot = await source.snapshot(SCOPE);
    const ids = new Set(snapshot.rows.map(row => row.id));
    for (const record of seeded) expect(ids.has(record.observationId)).toBe(true);

    const partitions = await source.readPartitions();
    const environment = partitions.find(partition => partition.domain === 'environment')!;
    expect(environment.installerRows).toBe(5);
    expect(environment.windowed).toBe(true);
    expect(environment.rows.length).toBe(5 + RecallCapacity.LIVE_ROWS_PER_DOMAIN);
    // The live window is the newest 256 of 300: the 44 oldest are out, the newest is in.
    expect(ids.has(liveRecords[0].observationId)).toBe(false);
    expect(ids.has(liveRecords[43].observationId)).toBe(false);
    expect(ids.has(liveRecords[44].observationId)).toBe(true);
    expect(ids.has(liveRecords[299].observationId)).toBe(true);
  });

  it('archiving one seeded row gives exactly one remove and nothing else', async () => {
    const { store, source } = setup();
    const seeded = Array.from({ length: 3 }, (_, index) => store.add(`seeded environment fact ${ index }`, true));
    store.add('live environment note', false);
    const first = await source.snapshot(SCOPE);

    store.archive(seeded[1]);
    const page = await source.changes(SCOPE, { epoch: first.epoch, after: first.watermark });

    expect(page.changes).toHaveLength(1);
    expect(page.changes[0]).toMatchObject({ kind: 'remove', id: seeded[1].observationId, revision: seeded[1].revisionId });
  });

  it('holds the installer cap and reports when it is exceeded', async () => {
    const { store, source } = setup();
    for (let index = 0; index < RecallCapacity.SEEDED_ROWS_TOTAL; index++) store.add(`seeded row ${ index }`, true);
    const atCap = await source.snapshot(SCOPE);
    expect(atCap.rows).toHaveLength(RecallCapacity.SEEDED_ROWS_TOTAL);
    expect(source.installerCapReached).toBe(false);

    store.add('one seeded row too many', true);
    const overCap = await source.snapshot(SCOPE);
    expect(overCap.rows).toHaveLength(RecallCapacity.SEEDED_ROWS_TOTAL);
    expect(source.installerCapReached).toBe(true);
  });

  it('never counts a live row as installer-authored', async () => {
    const { store, reader, source } = setup();
    store.add('seeded environment fact', true);
    for (let index = 0; index < 10; index++) store.add(`live environment note ${ index }`, false);

    const partitions = await source.readPartitions();
    const environment = partitions.find(partition => partition.domain === 'environment')!;
    expect(environment.installerRows).toBe(1);
    expect(environment.rows).toHaveLength(11);
    expect(reader.listCalls.length).toBeGreaterThan(0);
    expect(reader.listCalls.every(call => call.excludeInstallerRows === true)).toBe(true);
  });
});

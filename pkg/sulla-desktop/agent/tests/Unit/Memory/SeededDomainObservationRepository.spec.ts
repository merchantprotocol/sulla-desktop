// SPDX-License-Identifier: GPL-2.0-or-later
// Story: "seed knowledge must still be recalled" — asked by Jonathon, Dec 16 2026 (v7 code removal epic, B3).
// Fails if: re-installing the seed duplicates or rewrites rows, an installer archive/retire stops being respected
// (a row someone else archived is re-seeded), or a removed seed item is not archived exactly once.

import { describe, expect, it } from 'vitest';

import { SeededDomainObservationRepository, type SeededDomainEntry } from '../../../database/repositories/SeededDomainObservationRepository';
import { FakeSeededDomainDatabase } from './FakeSeededDomainDatabase';

const WRITER = 'memory-seed';

const entry = (key: string, content: string): SeededDomainEntry => ({
  key: `seed:${ key }`, domain: 'environment', content, level: 'fact', basis: 'seed', evidence: 'shipped memory seed',
});

function setup() {
  const database = new FakeSeededDomainDatabase();
  let next = 0;
  const createId = () => `00000000-0000-4000-8000-${ String(++next).padStart(12, '0') }`;
  const repository = new SeededDomainObservationRepository(database as never, undefined, createId);
  const sync = (entries: SeededDomainEntry[]) => repository.sync({ namespace: 'seed:', writtenBy: WRITER, entries, archiveReason: 'no longer shipped' });
  return { database, sync };
}

describe('seeded domain observations', () => {
  it('re-installing the same seed writes nothing and adds no duplicates', async () => {
    const { database, sync } = setup();
    const entries = [entry('a', 'Seed fact A.'), entry('b', 'Seed fact B.'), entry('c', 'Seed fact C.')];

    expect(await sync(entries)).toMatchObject({ created: 3, unchanged: 0 });
    const writesAfterFirst = database.writes.length;

    expect(await sync(entries)).toMatchObject({ created: 0, updated: 0, archived: 0, unchanged: 3 });
    expect(database.writes).toHaveLength(writesAfterFirst);
    expect(database.observations).toHaveLength(3);
    expect(database.revisions).toHaveLength(3);
  });

  it('only touches the domain store, never the retired v7 subject_memory tables', async () => {
    const { database, sync } = setup();
    await sync([entry('a', 'Seed fact A.')]);
    await sync([entry('a', 'Seed fact A.')]);
    expect(database.statements.some(sql => /subject_memory/i.test(sql))).toBe(false);
  });

  it('archives a seed item that is no longer shipped exactly once', async () => {
    const { database, sync } = setup();
    await sync([entry('a', 'Seed fact A.'), entry('b', 'Seed fact B.')]);

    expect(await sync([entry('a', 'Seed fact A.')])).toMatchObject({ archived: 1, unchanged: 1 });
    expect(await sync([entry('a', 'Seed fact A.')])).toMatchObject({ archived: 0, unchanged: 1 });
    expect(database.activeCount()).toBe(1);
  });

  it('does not re-seed a row that someone else archived', async () => {
    const { database, sync } = setup();
    await sync([entry('a', 'Seed fact A.')]);
    database.archiveBy('seeded:seed:a', 'user');

    expect(await sync([entry('a', 'Seed fact A.')])).toMatchObject({ skipped: 1, created: 0, reactivated: 0 });
    expect(database.activeCount()).toBe(0);
    expect(database.observations).toHaveLength(1);
  });

  it('supersedes a changed seed sentence in place instead of adding a second observation', async () => {
    const { database, sync } = setup();
    await sync([entry('a', 'Seed fact A.')]);

    expect(await sync([entry('a', 'Seed fact A, revised.')])).toMatchObject({ updated: 1, created: 0 });
    expect(database.observations).toHaveLength(1);
    expect(database.revisions.filter(row => row.is_current).map(row => row.content)).toEqual(['Seed fact A, revised.']);
  });
});

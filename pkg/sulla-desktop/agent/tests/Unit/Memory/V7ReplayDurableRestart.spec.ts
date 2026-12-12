// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  BetterSqliteV7ReplayDatabaseFactory,
  CryptoV7ReplayJournalIdFactory,
  NodeV7ReplayReadonlyFileSystem,
  V7OfflineReplayService,
  V7ReplayFixtureReader,
  V7ReplayJournalSchema,
  V7ReplayLineageExtractor,
  V7ReplayPlanValidator,
  V7ReplayReconciliationPlanner,
  V7ReplaySourceParser,
  V7ReplaySQLiteJournalRepository,
  V7ReplaySyntheticRunner,
} from '@pkg/agent/memory/v7-replay';

const roots: string[] = [];
const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const identityKey = (relation: string, ...parts: string[]): string => JSON.stringify([relation, ...parts]);
const sourceRows: Record<string, readonly unknown[]> = {
  subjects: [
    { slug: 'root', name: 'Root', kind: 'project', aliases: [], parent: null, overview: null, status: null },
    { slug: 'child', name: 'Child', kind: 'project', aliases: [], parent: 'root', overview: null, status: null },
  ],
  episodes: [{ id: 'ep-old', ts: 1, source: 'user', text: 'old', keys: ['root'], refs: [], conversation_id: null, sentiment: null, worker: null, superseded_by: 'ep-new' }],
  items: [
    { id: 'item-old', kind: 'conclusion', ptype: null, text: 'old', why: null, scope: ['root'], origin: 'user_stated', ts: 1, supersedes: null, superseded_by: 'item-new', always_on: false, skill_slug: null, worker: null },
    { id: 'item-new', kind: 'conclusion', ptype: null, text: 'new', why: null, scope: ['root'], origin: 'user_stated', ts: 2, supersedes: 'item-old', superseded_by: null, always_on: false, skill_slug: null, worker: null },
  ],
  evidence: [], overviews: [], skills: [],
  gaps: [
    { id: 7, item_id: 'item-old', new_item_id: 'item-new', resolved_by: 'synthetic' },
    { id: 9, note: 'ambiguous-a' },
    { id: 9, note: 'ambiguous-b' },
  ],
};
const sourceContents = JSON.stringify({ version: 7, ...sourceRows });

async function fixture(tamperDigest = false): Promise<{ root: string; fixtureRoot: string; journalPath: string }> {
  const root = await mkdtemp(join(tmpdir(), 'v7-replay-restart-'));
  roots.push(root);
  const fixtureRoot = join(root, 'fixtures');
  const journalRoot = join(root, 'journal');
  await mkdir(fixtureRoot);
  await mkdir(journalRoot);
  await writeFile(join(fixtureRoot, 'source.json'), sourceContents, 'utf8');
  const digest = tamperDigest ? '0'.repeat(64) : sha256(sourceContents);
  await writeFile(join(fixtureRoot, V7ReplayFixtureReader.MANIFEST_FILE), [
    'format=sulla-v7-replay-fixture-v1', 'profile=synthetic', 'manifestVersion=1', 'exportVersion=7',
    'sourceFile=source.json', `sourceBytes=${Buffer.byteLength(sourceContents)}`, `sourceSha256=${digest}`, '',
  ].join('\n'), 'utf8');
  return { root, fixtureRoot, journalPath: join(journalRoot, 'qualification.v7-replay-journal.sqlite') };
}

function runner(fixtureRoot: string, journalPath: string): V7ReplaySyntheticRunner {
  const parser = new V7ReplaySourceParser();
  const sink = new V7ReplaySQLiteJournalRepository(
    new BetterSqliteV7ReplayDatabaseFactory(journalPath, fixtureRoot),
    new V7ReplayJournalSchema(), new V7ReplayLineageExtractor(), new CryptoV7ReplayJournalIdFactory()
  );
  return new V7ReplaySyntheticRunner(
    new V7ReplayFixtureReader(fixtureRoot, new NodeV7ReplayReadonlyFileSystem(), parser),
    new V7OfflineReplayService(parser, new V7ReplayReconciliationPlanner(), new V7ReplayPlanValidator(), sink)
  );
}

afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

describe('Stage C durable replay restart and rollback qualification', () => {
  // Story: Jonathon can qualify replay only from a bounded synthetic manifest whose digest matches the exact read-only source bytes
  // Asked: 2026-12-11 · Source: Stage C independent synthetic durable replay and rollback qualification brief
  // Catches: a changed source being accepted under the manifest's trusted digest
  it('fails closed before creating a journal when source bytes mismatch the manifest digest', async () => {
    const paths = await fixture(true);
    await expect(runner(paths.fixtureRoot, paths.journalPath).replay()).rejects.toThrow('digest does not match');
    await expect(readFile(paths.journalPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // Story: Jonathon can replay one exact v7 synthetic restore point twice without duplicate archival or target rows while corrections, gaps, and ambiguous rows remain auditable
  // Asked: 2026-12-11 · Source: Stage C independent synthetic durable replay and rollback qualification brief
  // Catches: retry duplication, normalized source loss, missing typed lineage, or ambiguous source becoming eligible
  it('archives exact source rows and typed lineage once, and returns the durable result on retry', async () => {
    const paths = await fixture();
    const first = await runner(paths.fixtureRoot, paths.journalPath).replay();
    const second = await runner(paths.fixtureRoot, paths.journalPath).replay();
    expect(second).toEqual({ ...first, alreadyApplied: true });

    const db = new Database(paths.journalPath, { readonly: true });
    try {
      const archived = db.prepare('SELECT relation, source_ordinal, raw_json FROM replay_source_rows ORDER BY relation, source_ordinal').all() as Array<{ relation: string; source_ordinal: number; raw_json: string }>;
      expect(archived).toHaveLength(first.sourceRows);
      for (const row of archived) expect(JSON.parse(row.raw_json)).toEqual(sourceRows[row.relation][row.source_ordinal]);
      expect((db.prepare('SELECT COUNT(*) AS count FROM replay_runs').get() as { count: number }).count).toBe(1);
      expect((db.prepare('SELECT COUNT(*) AS count FROM replay_artifacts').get() as { count: number }).count).toBe(1);
      expect((db.prepare('SELECT COUNT(*) AS count FROM replay_target_rows').get() as { count: number }).count).toBe(first.insertedRows);
      expect(db.prepare("SELECT source_relation, edge_kind, source_field, target_identity_key FROM replay_lineage_edges WHERE edge_kind = 'correction' ORDER BY source_relation, source_field").all()).toEqual([
        { source_relation: 'episodes', edge_kind: 'correction', source_field: 'superseded_by', target_identity_key: identityKey('episodes', 'ep-new') },
        { source_relation: 'items', edge_kind: 'correction', source_field: 'superseded_by', target_identity_key: identityKey('items', 'item-new') },
        { source_relation: 'items', edge_kind: 'correction', source_field: 'supersedes', target_identity_key: identityKey('items', 'item-old') },
      ]);
      expect(db.prepare("SELECT source_field, edge_kind FROM replay_lineage_edges WHERE source_relation = 'gaps' AND source_ordinal = 0 ORDER BY source_field").all()).toEqual([
        { source_field: 'item_id', edge_kind: 'soft_reference' }, { source_field: 'new_item_id', edge_kind: 'soft_reference' }, { source_field: 'resolved_by', edge_kind: 'opaque' },
      ]);
      expect(db.prepare("SELECT source_ordinal, disposition FROM replay_source_dispositions WHERE relation = 'gaps' AND source_ordinal IN (1,2) ORDER BY source_ordinal").all()).toEqual([
        { source_ordinal: 1, disposition: 'quarantined' }, { source_ordinal: 2, disposition: 'quarantined' },
      ]);
      expect(db.prepare('SELECT identity_key FROM replay_target_rows WHERE identity_key = ?').get(identityKey('gaps', '9'))).toBeUndefined();
    } finally { db.close(); }
  });

  // Story: Jonathon can close replay, reopen the durable journal independently, and roll back only rows still owned unchanged by that replay
  // Asked: 2026-12-11 · Source: Stage C independent synthetic durable replay and rollback qualification brief
  // Catches: rollback overwriting a writer touch/new incarnation, deleting archival evidence, reactivating rolled-back data, or losing counts on restart
  it('uses ownership CAS after restart and permanently fences a rolled-back source digest', async () => {
    const paths = await fixture();
    const report = await runner(paths.fixtureRoot, paths.journalPath).replay();
    const db = new Database(paths.journalPath);
    const touchedKey = identityKey('subjects', 'child');
    const reincarnatedKey = identityKey('items', 'item-new');
    db.prepare('UPDATE replay_target_rows SET row_version = row_version + 1 WHERE identity_key = ?').run(touchedKey);
    db.prepare("UPDATE replay_target_rows SET incarnation_id = 'writer-incarnation', owner_kind = 'writer', owner_run_id = NULL, owner_generation = NULL, row_version = row_version + 1 WHERE identity_key = ?").run(reincarnatedKey);
    db.prepare("INSERT INTO replay_target_rows (identity_key, identity_json, payload_json, value_sha256, incarnation_id, generation, row_version, eligible, owner_kind) VALUES (?, ?, ?, ?, 'writer-only-incarnation', 99, 1, 1, 'writer')")
      .run(identityKey('subjects', 'writer-only'), JSON.stringify({ relation: 'subjects', parts: ['writer-only'], key: identityKey('subjects', 'writer-only') }), JSON.stringify({ slug: 'writer-only' }), sha256(JSON.stringify({ slug: 'writer-only' })));
    db.close();

    const rollback = await runner(paths.fixtureRoot, paths.journalPath).rollback(report.sourceSha256);
    expect(rollback.rowsPreservedAsChangedOrWriterOwned).toBe(2);
    expect(rollback.rowsMadeIneligible).toBe(report.insertedRows - 2);
    await expect(runner(paths.fixtureRoot, paths.journalPath).replay()).rejects.toThrow('rolled back; refusing');

    const reopened = new Database(paths.journalPath, { readonly: true });
    try {
      expect(reopened.prepare('SELECT eligible, row_version FROM replay_target_rows WHERE identity_key = ?').get(touchedKey)).toEqual({ eligible: 1, row_version: 2 });
      expect(reopened.prepare('SELECT eligible, owner_kind FROM replay_target_rows WHERE identity_key = ?').get(reincarnatedKey)).toEqual({ eligible: 1, owner_kind: 'writer' });
      expect(reopened.prepare('SELECT eligible, owner_kind FROM replay_target_rows WHERE identity_key = ?').get(identityKey('subjects', 'writer-only'))).toEqual({ eligible: 1, owner_kind: 'writer' });
      expect((reopened.prepare('SELECT COUNT(*) AS count FROM replay_artifacts').get() as { count: number }).count).toBe(1);
      expect((reopened.prepare("SELECT COUNT(*) AS count FROM replay_lineage_edges WHERE edge_kind = 'correction'").get() as { count: number }).count).toBe(3);
      expect(reopened.prepare('SELECT state, report_json FROM replay_runs').get()).toMatchObject({ state: 'rolled_back' });
      expect((reopened.prepare("SELECT COUNT(*) AS count FROM replay_ownership WHERE rollback_outcome IS NOT NULL").get() as { count: number }).count).toBe(report.insertedRows);
    } finally { reopened.close(); }
  });
});

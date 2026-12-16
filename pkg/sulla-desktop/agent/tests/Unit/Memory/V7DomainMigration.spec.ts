// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// The real V7DomainMigration entry point runs its rendered SQL on a disposable in-process Postgres (PGlite)
// seeded with synthetic v7 subject memory. Nothing here touches a live database.
//
// Stories (asked by Jonathon 2026-12-15, Product Owner chat; FEATURE-multi-domain-memory.md Revision 4,
// ACCEPTANCE-multi-domain-memory.md last 4 lines):
//  S3 the v7 migration is idempotent: a second run inserts 0 rows
//  S4 rollback removes only migrated rows, never writer rows created after the switch
//  S5 retired / superseded v7 items become history, ambiguous ones are archived (never dropped), v7 rows unchanged
//  S6 every migrated row carries provenance: v7 item id, kind, why, date
//  S7 the generated sql/*.sql files match what V7DomainMigrationSql renders
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { up as up0133 } from '../../../database/migrations/0133_create_v7_subject_memory';
import { up as up0135 } from '../../../database/migrations/0135_seeded_subject_memory';
import { up as up0170 } from '../../../database/migrations/0170_episode_checkin_supersede';
import { up as up0176 } from '../../../database/migrations/0176_subject_memory_item_retire';
import { up as up0193 } from '../../../database/migrations/0193_create_multi_domain_observation_storage';
import { up as up0198 } from '../../../database/migrations/0198_create_v7_domain_migration_ledger';
import { V7DomainMigration } from '../../../memory/migration/V7DomainMigration';
import { V7DomainMigrationSqlFiles } from '../../../memory/migration/V7DomainMigrationSqlFiles';
import { V7DomainMigrationRepository, type V7DomainMigrationDatabase } from '../../../memory/migration/Repositories/V7DomainMigrationRepository';

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0); // 2026-11-01T12:00:00Z
const DAY = 86_400_000;
const MARKER = 'migration:v7-subject-memory@1';

/** The transaction surface the repository wants, backed by PGlite. */
function pgliteDatabase(db: PGlite): V7DomainMigrationDatabase {
  return {
    async transaction(callback) {
      await db.exec('BEGIN');
      try {
        const result = await callback({ query: (sql: string) => db.exec(sql) } as never);
        await db.exec('COMMIT');
        return result;
      } catch (error) {
        await db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

async function rows<T = Record<string, any>>(db: PGlite, sql: string): Promise<T[]> {
  return (await db.query<T>(sql)).rows;
}

describe('V7DomainMigration', { timeout: 60_000 }, () => {
  let db: PGlite;
  let migration: V7DomainMigration;

  const metric = (metrics: { metric: string; value: number }[], name: string) => metrics.find(m => m.metric === name)?.value;

  /** After the switch the live writer revises a migrated observation and adds one of its own. */
  async function writerActivityAfterSwitch(): Promise<{ observation_id: string; revision_id: string }> {
    const migrated = (await rows<{ observation_id: string; revision_id: string }>(db, `
      SELECT observation_id, revision_id FROM memory_v7_domain_migration_ledger WHERE v7_item_id = 'dont-1'`))[0];
    await db.exec(`
      UPDATE multi_domain_observation_revisions SET is_current = FALSE, superseded_by_revision_id = NULL WHERE revision_id = '${ migrated.revision_id }';
      INSERT INTO multi_domain_observation_revisions
        (revision_id, observation_id, domain, scope, revision_number, content, content_hash, level, source_thread_id, source_conversation_id,
         from_seq, to_seq, evidence, is_current, supersedes_revision_id, written_by)
      VALUES ('aaaaaaaa-0000-4000-8000-000000000001', '${ migrated.observation_id }', 'projects', 'global', 2, 'Writer revision of the rule.',
        '${ 'a'.repeat(64) }', 'fact', 'thread-live', 'conv-live', 1, 2, 'Writer saw it.', TRUE, '${ migrated.revision_id }', 'writer:projects');
      UPDATE multi_domain_observations SET current_revision_id = 'aaaaaaaa-0000-4000-8000-000000000001' WHERE observation_id = '${ migrated.observation_id }';
      INSERT INTO multi_domain_observations (observation_id, domain, scope, current_revision_id)
        VALUES ('bbbbbbbb-0000-4000-8000-000000000001', 'agent', 'global', 'bbbbbbbb-0000-4000-8000-0000000000a1');
      INSERT INTO multi_domain_observation_revisions
        (revision_id, observation_id, domain, scope, revision_number, content, content_hash, level, source_thread_id, source_conversation_id,
         from_seq, to_seq, evidence, written_by)
      VALUES ('bbbbbbbb-0000-4000-8000-0000000000a1', 'bbbbbbbb-0000-4000-8000-000000000001', 'agent', 'global', 1, 'Writer-only memory.',
        '${ 'b'.repeat(64) }', 'fact', 'thread-live', 'conv-live', 3, 4, 'Writer saw it too.', 'writer:agent');
    `);
    return migrated;
  }

  // One in-process Postgres for the file (starting one is the slow part); each test reseeds it from scratch.
  beforeAll(async() => {
    db = new PGlite();
    for (const sql of [up0133, up0135, up0170, up0176, up0193, up0198]) await db.exec(sql);
    migration = new V7DomainMigration(new V7DomainMigrationRepository(pgliteDatabase(db)));
  }, 120_000);

  afterAll(async() => {
    await db.close();
  });

  beforeEach(async() => {
    await db.exec(`
      TRUNCATE memory_v7_domain_migration_ledger, multi_domain_observation_evidence, multi_domain_observation_revisions, multi_domain_observations;
      DELETE FROM subject_memory.items; DELETE FROM subject_memory.subjects;
      INSERT INTO subject_memory.subjects (slug, kind, name) VALUES
        ('global', 'global', 'Global'), ('sulla-desktop', 'project', 'Sulla Desktop'), ('cloudflare', 'project', 'Cloudflare');
      INSERT INTO subject_memory.items (id, kind, ptype, text, why, scope, origin, ts) VALUES
        ('dont-1', 'policy', 'dont', 'Never send mail without a tap.', 'It was sent twice once.', '{sulla-desktop}', 'user_stated', ${ T0 }),
        ('true-1', 'conclusion', NULL, 'The edge cache holds 4 hours.', 'Observed in logs.', '{cloudflare}', 'observed_outcome', ${ T0 + DAY }),
        ('prefer-1', 'policy', 'preference', 'Keep replies short.', NULL, '{global}', 'user_stated', ${ T0 + 2 * DAY }),
        ('old-1', 'conclusion', NULL, 'Deploys run on Fridays.', NULL, '{sulla-desktop}', 'model_inferred', ${ T0 + 3 * DAY }),
        ('retired-1', 'policy', 'do', 'Use the old gateway.', 'Was the only one.', '{sulla-desktop}', 'user_stated', ${ T0 + 4 * DAY }),
        ('mixed-1', 'policy', 'lesson', 'Applies to two worlds.', NULL, '{sulla-desktop,cloudflare}', 'model_inferred', ${ T0 + 5 * DAY }),
        ('unknown-1', 'policy', 'direction', 'Subject nobody mapped.', NULL, '{nonexistent-subject}', 'user_stated', ${ T0 + 6 * DAY });
      INSERT INTO subject_memory.items (id, kind, ptype, text, scope, origin, ts, supersedes) VALUES
        ('new-1', 'conclusion', NULL, 'Deploys run on Mondays.', '{sulla-desktop}', 'user_stated', ${ T0 + 7 * DAY }, 'old-1');
      UPDATE subject_memory.items SET retired_ts = ${ T0 + 8 * DAY }, retired_reason = 'gateway removed', retired_by = 'jonathon' WHERE id = 'retired-1';
    `);
  });

  // Story: Jonathon can run the v7 -> domain memory migration twice so that a retry never duplicates memory
  // Asked: 2026-12-15 · Source: Product Owner chat, ACCEPTANCE-multi-domain-memory.md
  // Catches: a rerun inserting observations, revisions, evidence or ledger rows again
  it('inserts nothing on the second run', async() => {
    const first = await migration.run();
    expect(metric(first, 'observations_inserted')).toBe(7); // 8 items, old-1 + new-1 share one chain
    expect(metric(first, 'revisions_inserted')).toBe(8);
    expect(metric(first, 'evidence_inserted')).toBe(8);
    expect(metric(first, 'ledger_rows_inserted')).toBe(8);

    const second = await migration.run();
    for (const name of ['observations_inserted', 'revisions_inserted', 'evidence_inserted', 'ledger_rows_inserted']) {
      expect(metric(second, name)).toBe(0);
    }
    expect((await rows(db, 'SELECT count(*)::int AS n FROM multi_domain_observation_revisions'))[0].n).toBe(8);
  });

  // Story: Retired and superseded v7 items become history, ambiguous ones are archived, v7 is untouched
  // Asked: 2026-12-15 · Source: Product Owner chat, ACCEPTANCE-multi-domain-memory.md
  // Catches: a retired/old item showing up as current memory, an ambiguous item dropped, or v7 rows rewritten
  it('turns retired and superseded items into history, archives ambiguous ones, and leaves v7 rows unchanged', async() => {
    const v7Before = await rows(db, 'SELECT * FROM subject_memory.items ORDER BY id');
    await migration.run();

    const byItem = Object.fromEntries((await rows<{ v7_item_id: string; classification: string; target_domain: string; status: string; archive_reason: string | null; is_current: boolean }>(db, `
      SELECT l.v7_item_id, l.classification, l.target_domain, o.status, o.archive_reason, r.is_current
        FROM memory_v7_domain_migration_ledger l
        JOIN multi_domain_observations o ON o.observation_id = l.observation_id
        JOIN multi_domain_observation_revisions r ON r.revision_id = l.revision_id`)).map(row => [row.v7_item_id, row]));

    // Live items stay current and active.
    expect(byItem['dont-1']).toMatchObject({ classification: 'current', target_domain: 'projects', status: 'active', is_current: true });
    expect(byItem['true-1']).toMatchObject({ classification: 'current', target_domain: 'environment', status: 'active' });
    expect(byItem['prefer-1']).toMatchObject({ classification: 'current', target_domain: 'human', status: 'active' });
    expect(byItem['new-1']).toMatchObject({ classification: 'current', status: 'active', is_current: true });

    // The replaced item is history: its revision is no longer the current one, and the chain stays one observation.
    expect(byItem['old-1']).toMatchObject({ classification: 'history', is_current: false });
    const chain = await rows<{ n: number }>(db, `
      SELECT count(DISTINCT observation_id)::int AS n FROM memory_v7_domain_migration_ledger WHERE v7_item_id IN ('old-1', 'new-1')`);
    expect(chain[0].n).toBe(1);

    // Retired item: archived with the v7 reason, not current active memory.
    expect(byItem['retired-1']).toMatchObject({ status: 'archived' });
    expect(byItem['retired-1'].archive_reason).toContain('gateway removed');

    // Ambiguous items are archived with the fixed reason, never dropped.
    for (const id of ['mixed-1', 'unknown-1']) {
      expect(byItem[id]).toMatchObject({ classification: 'ambiguous', status: 'archived', archive_reason: 'migration:ambiguous' });
    }

    expect(await rows(db, 'SELECT * FROM subject_memory.items ORDER BY id')).toEqual(v7Before);
  });

  // Story: every migrated memory says where it came from (v7 item id, kind, why, date)
  // Asked: 2026-12-15 · Source: Product Owner chat, ACCEPTANCE-multi-domain-memory.md
  // Catches: provenance lost in migration, so a migrated rule can't be traced to its v7 origin
  it('records v7 item id, kind label, why and original date on every migrated row', async() => {
    await migration.run();

    const dont = (await rows<{ source_thread_id: string; evidence: string; level: string; created_at: Date; written_by: string }>(db, `
      SELECT r.source_thread_id, r.evidence, r.level, r.created_at, r.written_by
        FROM multi_domain_observation_revisions r JOIN memory_v7_domain_migration_ledger l ON l.revision_id = r.revision_id
       WHERE l.v7_item_id = 'dont-1'`))[0];
    expect(dont.source_thread_id).toBe('v7:dont-1');
    expect(dont.evidence).toContain('Migrated from v7 subject memory item dont-1');
    expect(dont.evidence).toContain("Kind: DON'T");
    expect(dont.evidence).toContain('Why: It was sent twice once.');
    expect(dont.evidence).toContain('Originally recorded: 2026-11-01T12:00:00Z');
    expect(dont.level).toBe('fact');
    expect(dont.created_at.toISOString()).toBe('2026-11-01T12:00:00.000Z');
    expect(dont.written_by).toBe(MARKER);

    // Every migrated item carries a kind label from the allowed set and its date; evidence rows mirror the revision.
    const all = await rows<{ evidence: string }>(db, `SELECT evidence FROM multi_domain_observation_revisions WHERE written_by = '${ MARKER }'`);
    expect(all).toHaveLength(8);
    for (const row of all) {
      expect(row.evidence).toMatch(/Kind: (DO|DON'T|LESSON|DECIDED|TRUE|PREFER) /);
      expect(row.evidence).toMatch(/Originally recorded: \d{4}-\d{2}-\d{2}T/);
    }
    const labels = await rows<{ v7_item_id: string; evidence: string; level: string }>(db, `
      SELECT l.v7_item_id, r.evidence, r.level FROM multi_domain_observation_revisions r
        JOIN memory_v7_domain_migration_ledger l ON l.revision_id = r.revision_id`);
    const label = (id: string) => /Kind: (\S+) /.exec(labels.find(row => row.v7_item_id === id)!.evidence)![1];
    expect(label('true-1')).toBe('TRUE');
    expect(label('prefer-1')).toBe('PREFER');
    expect(label('mixed-1')).toBe('LESSON');
    expect(label('unknown-1')).toBe('DECIDED');
    expect(label('retired-1')).toBe('DO');
    expect(labels.find(row => row.v7_item_id === 'true-1')!.level).toBe('inference');
    expect((await rows<{ n: number }>(db, 'SELECT count(*)::int AS n FROM multi_domain_observation_evidence'))[0].n).toBe(8);
  });

  // Story: Rolling the migration back removes only migrated rows, never what the writers saved afterwards
  // Asked: 2026-12-15 · Source: Product Owner chat, ACCEPTANCE-multi-domain-memory.md
  // Catches: rollback deleting a writer's new memory or a writer revision sitting on a migrated observation
  it('rollback deletes migrated rows but keeps writer rows, including a writer revision on a migrated observation', async() => {
    await migration.run();

    const migrated = await writerActivityAfterSwitch();

    const result = await migration.rollback();
    expect(metric(result, 'revisions_deleted')).toBe(8);

    // All migrated rows are gone.
    expect((await rows<{ n: number }>(db, `SELECT count(*)::int AS n FROM multi_domain_observation_revisions WHERE written_by = '${ MARKER }'`))[0].n).toBe(0);
    expect((await rows<{ n: number }>(db, `SELECT count(*)::int AS n FROM multi_domain_observation_evidence WHERE written_by = '${ MARKER }'`))[0].n).toBe(0);
    expect((await rows<{ n: number }>(db, 'SELECT count(*)::int AS n FROM memory_v7_domain_migration_ledger'))[0].n).toBe(0);

    // Both writer rows survive; the revised observation now starts at revision 1 and is its own current head.
    const left = await rows<{ revision_id: string; observation_id: string; revision_number: number; is_current: boolean; content: string; supersedes_revision_id: string | null }>(db,
      'SELECT revision_id, observation_id, revision_number, is_current, content, supersedes_revision_id FROM multi_domain_observation_revisions ORDER BY content');
    expect(left.map(r => r.content)).toEqual(['Writer revision of the rule.', 'Writer-only memory.']);
    const revised = left.find(r => r.content === 'Writer revision of the rule.')!;
    expect(revised).toMatchObject({ revision_number: 1, is_current: true, supersedes_revision_id: null });
    const heads = await rows<{ observation_id: string; current_revision_id: string }>(db, 'SELECT observation_id, current_revision_id FROM multi_domain_observations ORDER BY observation_id');
    expect(heads).toHaveLength(2);
    expect(heads.find(h => h.observation_id === migrated.observation_id)!.current_revision_id).toBe(revised.revision_id);
  });

  // Story: Rolling the migration back and running it again works, so a bad run can be undone and retried
  // Asked: 2026-12-15 · Source: Product Owner chat, ACCEPTANCE-multi-domain-memory.md
  // Catches: a rollback that leaves state the next run trips over
  it('can run again after a rollback', async() => {
    await migration.run();
    await migration.rollback();
    expect(metric(await migration.run(), 'observations_inserted')).toBe(7);
  });

  // Story: Rolling back after a live writer revised a migrated memory, then running again, still works and never overwrites the writer
  // Asked: 2026-12-15 · Source: Product Owner chat, ACCEPTANCE-multi-domain-memory.md (fixed in #4021)
  // Catches: the rerun failing on the evidence FK, or re-inserting a chain the writer kept (6 observations, not 7)
  it('can run again after a rollback that kept a writer revision', async() => {
    await migration.run();
    await writerActivityAfterSwitch();
    await migration.rollback();
    const again = await migration.run();
    expect(metric(again, 'observations_inserted')).toBe(6); // the writer-kept chain is left to the writer
    expect(metric(again, 'chains_left_to_writers')).toBe(1);
    const kept = await rows<{ content: string }>(db, `
      SELECT r.content FROM multi_domain_observation_revisions r WHERE r.is_current AND r.content = 'Writer revision of the rule.'`);
    expect(kept).toHaveLength(1);
  });
});

// Story: The committed psql scripts are exactly what the app's migration renders
// Asked: 2026-12-15 · Source: Product Owner chat, ACCEPTANCE-multi-domain-memory.md
// Catches: someone editing a map or the SQL class without regenerating sql/*.sql, so operators run stale SQL
describe('V7DomainMigration generated SQL files', () => {
  it('match what V7DomainMigrationSql renders', () => {
    const rendered = new V7DomainMigrationSqlFiles({ writeFile: () => undefined }).render();
    const directory = path.resolve(__dirname, '../../../memory/migration/sql');
    expect(Object.keys(rendered).sort()).toEqual(['reconcile.sql', 'rollback.sql', 'run.sql']);
    for (const [name, text] of Object.entries(rendered)) {
      expect(readFileSync(path.join(directory, name), 'utf8'), name).toBe(text);
    }
  });
});

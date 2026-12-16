// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Migration v7-subject-memory@2 (re-home by supersede) runs its real rendered SQL on a disposable in-process
// Postgres (PGlite), on top of @1, seeded with synthetic v7 subject memory. Nothing here touches a live database.
//
// Stories (asked by Jonathon 2026-12-15, Product Owner chat; re-home rule for @2):
//  a no v7 skill is migrated: 0 migrated rows are active in the skills domain after @2
//  b personal -> human; Sulla system subjects and tool-* -> environment; Sulla products (sulla-desktop) stay in projects
//  c @2 deletes nothing: the @1 row is archived by @2 and a new active row sits in the target domain
//  d a rerun of @2 inserts 0
//  e the @2 rollback returns the exact @1 state and keeps writer rows
//  f chains a live writer touched are skipped
//  g committed sql/v2/*.sql equal the renderer output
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
import { V7DomainMigrationIdentity } from '../../../memory/migration/V7DomainMigrationIdentity';
import { V7DomainMigrationSqlFiles } from '../../../memory/migration/V7DomainMigrationSqlFiles';
import { V7DomainMigrationRepository, type V7DomainMigrationDatabase } from '../../../memory/migration/Repositories/V7DomainMigrationRepository';
import { V7DomainRehomeSql } from '../../../memory/migration/Repositories/V7DomainRehomeSql';

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0);
const DAY = 86_400_000;
const M2 = 'migration:v7-subject-memory@2';
const V2 = 'v7-subject-memory@2';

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

describe('V7DomainMigration @2 re-home', { timeout: 60_000 }, () => {
  let db: PGlite;
  let v1: V7DomainMigration;
  let v2: V7DomainMigration;

  const metric = (metrics: { metric: string; value: number }[], name: string) => metrics.find(m => m.metric === name)?.value;
  const INSERT_METRICS = ['observations_inserted', 'revisions_inserted', 'evidence_inserted', 'ledger_rows_inserted'];

  /** Where each v7 item's migrated observation lives for a given migration version. */
  async function homes(version: string) {
    return Object.fromEntries((await rows<{ v7_item_id: string; domain: string; status: string; archived_by: string | null; archive_reason: string | null }>(db, `
      SELECT l.v7_item_id, o.domain, o.status, o.archived_by, o.archive_reason
        FROM memory_v7_domain_migration_ledger l JOIN multi_domain_observations o ON o.observation_id = l.observation_id
       WHERE l.migration_version = '${ version }'`)).map(r => [r.v7_item_id, r]));
  }

  /** Every migrated row in a fixed order, to compare "exact state" before and after. */
  async function snapshot(): Promise<unknown> {
    return {
      observations: await rows(db, 'SELECT to_jsonb(o) AS r FROM multi_domain_observations o ORDER BY observation_id'),
      revisions: await rows(db, 'SELECT to_jsonb(r) AS r FROM multi_domain_observation_revisions r ORDER BY revision_id'),
      evidence: await rows(db, 'SELECT to_jsonb(e) AS r FROM multi_domain_observation_evidence e ORDER BY evidence_id'),
      ledger: await rows(db, 'SELECT to_jsonb(l) AS r FROM memory_v7_domain_migration_ledger l ORDER BY migration_version, v7_item_id'),
    };
  }

  /** A live writer adds a revision to the observation currently holding a v7 item (version = the ledger it lives in). */
  async function writerRevises(itemId: string, version: string): Promise<string> {
    const home = (await rows<{ observation_id: string; revision_id: string; domain: string }>(db, `
      SELECT l.observation_id, l.revision_id, o.domain FROM memory_v7_domain_migration_ledger l
        JOIN multi_domain_observations o ON o.observation_id = l.observation_id
       WHERE l.migration_version = '${ version }' AND l.v7_item_id = '${ itemId }'`))[0];
    await db.exec(`
      UPDATE multi_domain_observation_revisions SET is_current = FALSE WHERE revision_id = '${ home.revision_id }';
      INSERT INTO multi_domain_observation_revisions
        (revision_id, observation_id, domain, scope, revision_number, content, content_hash, level, source_thread_id, source_conversation_id,
         from_seq, to_seq, evidence, is_current, supersedes_revision_id, written_by)
      VALUES ('aaaaaaaa-0000-4000-8000-000000000002', '${ home.observation_id }', '${ home.domain }', 'global', 2, 'Writer revision.',
        '${ 'c'.repeat(64) }', 'fact', 'thread-live', 'conv-live', 1, 2, 'Writer saw it.', TRUE, '${ home.revision_id }', 'writer:${ home.domain }');
      UPDATE multi_domain_observations SET current_revision_id = 'aaaaaaaa-0000-4000-8000-000000000002' WHERE observation_id = '${ home.observation_id }';
    `);
    return home.observation_id;
  }

  async function writerOnlyObservation(): Promise<void> {
    await db.exec(`
      INSERT INTO multi_domain_observations (observation_id, domain, scope, current_revision_id)
        VALUES ('bbbbbbbb-0000-4000-8000-000000000002', 'agent', 'global', 'bbbbbbbb-0000-4000-8000-0000000000a2');
      INSERT INTO multi_domain_observation_revisions
        (revision_id, observation_id, domain, scope, revision_number, content, content_hash, level, source_thread_id, source_conversation_id,
         from_seq, to_seq, evidence, written_by)
      VALUES ('bbbbbbbb-0000-4000-8000-0000000000a2', 'bbbbbbbb-0000-4000-8000-000000000002', 'agent', 'global', 1, 'Writer-only memory.',
        '${ 'd'.repeat(64) }', 'fact', 'thread-live', 'conv-live', 3, 4, 'Writer saw it too.', 'writer:agent');
    `);
  }

  beforeAll(async() => {
    db = new PGlite();
    for (const sql of [up0133, up0135, up0170, up0176, up0193, up0198]) await db.exec(sql);
    const database = pgliteDatabase(db);
    v1 = new V7DomainMigration(new V7DomainMigrationRepository(database));
    v2 = new V7DomainMigration(new V7DomainMigrationRepository(database, new V7DomainRehomeSql()), V7DomainMigrationIdentity.REHOME);
  }, 120_000);

  afterAll(async() => {
    await db.close();
  });

  beforeEach(async() => {
    await db.exec(`
      TRUNCATE memory_v7_domain_migration_ledger, multi_domain_observation_evidence, multi_domain_observation_revisions, multi_domain_observations;
      DELETE FROM subject_memory.items; DELETE FROM subject_memory.subjects;
      INSERT INTO subject_memory.subjects (slug, kind, name) VALUES
        ('global', 'global', 'Global'), ('personal', 'major', 'Personal'), ('sulla', 'major', 'Sulla'),
        ('sulla-agents', 'system', 'Sulla agents'), ('sulla-vm', 'system', 'Sulla VM'), ('tool-github', 'tool', 'GitHub tool'),
        ('sulla-desktop', 'project', 'Sulla Desktop');
      INSERT INTO subject_memory.items (id, kind, ptype, text, why, scope, origin, ts, skill_slug) VALUES
        ('personal-1',  'policy', 'do', 'The garage door code is rotated yearly.', NULL, '{personal}',      'user_stated', ${ T0 }, NULL),
        ('sulla-1',     'policy', 'do', 'Sulla keeps one memory writer per domain.', NULL, '{sulla}',         'user_stated', ${ T0 + DAY }, NULL),
        ('system-1',    'policy', 'do', 'Agents report progress at each milestone.', NULL, '{sulla-agents}', 'user_stated', ${ T0 + 2 * DAY }, NULL),
        ('tool-1',      'policy', 'do', 'Open a PR before merging with the github tool.', NULL, '{tool-github}', 'user_stated', ${ T0 + 3 * DAY }, NULL),
        ('product-1',   'policy', 'do', 'Desktop ships the chat composer in the sidebar.', NULL, '{sulla-desktop}', 'user_stated', ${ T0 + 4 * DAY }, NULL),
        ('skill-1',     'policy', 'do', 'Run the deploy checklist before release.', NULL, '{sulla-desktop}', 'user_stated', ${ T0 + 5 * DAY }, 'deploy-checklist'),
        ('skill-2',     'policy', 'do', 'Debug the VM by reading its boot log first.', NULL, '{sulla}',       'user_stated', ${ T0 + 6 * DAY }, 'vm-debug');
    `);
  });

  // Story: No v7 skill becomes a memory, so the skills domain holds no migrated rows after the re-home
  // Asked: 2026-12-15 · Source: Product Owner chat, @2 re-home rule
  // Catches: a v7 item with a skill slug still active in the skills domain after @2
  it('leaves 0 migrated rows active in the skills domain', async() => {
    await v1.run();
    const before = await homes('v7-subject-memory@1');
    expect(before['skill-1'].domain).toBe('skills'); // @1 put skills there: the re-home has something to move
    expect(before['skill-2'].domain).toBe('skills');

    await v2.run();
    const [{ n }] = await rows<{ n: number }>(db, `
      SELECT count(*)::int AS n FROM multi_domain_observations WHERE domain = 'skills' AND status = 'active'`);
    expect(n).toBe(0);
    const after = await homes(V2);
    expect(after['skill-1']).toMatchObject({ domain: 'projects', status: 'active' }); // routed by subject instead
    expect(after['skill-2']).toMatchObject({ domain: 'environment', status: 'active' });
  });

  // Story: Personal memory goes to the human domain, Sulla system and tool memory to environment, Sulla products stay in projects
  // Asked: 2026-12-15 · Source: Product Owner chat, @2 re-home rule
  // Catches: a subject routed to the wrong domain, e.g. sulla-desktop pulled out of projects or personal left in projects
  it('routes personal to human, Sulla system and tool-* to environment, and keeps Sulla products in projects', async() => {
    await v1.run();
    const before = await homes('v7-subject-memory@1');
    expect(before['personal-1'].domain).toBe('projects'); // @1 had them all in projects
    await v2.run();

    const after = await homes(V2);
    expect(after['personal-1']).toMatchObject({ domain: 'human', status: 'active' });
    expect(after['sulla-1']).toMatchObject({ domain: 'environment', status: 'active' });
    expect(after['system-1']).toMatchObject({ domain: 'environment', status: 'active' });
    expect(after['tool-1']).toMatchObject({ domain: 'environment', status: 'active' });
    expect(after['product-1']).toBeUndefined(); // already in projects at @1: nothing to re-home
    const stay = (await homes('v7-subject-memory@1'))['product-1'];
    expect(stay).toMatchObject({ domain: 'projects', status: 'active', archived_by: null });
  });

  // Story: The re-home deletes nothing: the old row is archived by @2 and a new active row lives in the target domain
  // Asked: 2026-12-15 · Source: Product Owner chat, @2 re-home rule
  // Catches: @2 deleting or overwriting an @1 observation or revision instead of archiving it
  it('archives the @1 row and writes a new active row in the target domain without deleting anything', async() => {
    await v1.run();
    const idsBefore = await rows<{ id: string }>(db, `
      SELECT observation_id AS id FROM multi_domain_observations UNION ALL SELECT revision_id FROM multi_domain_observation_revisions
      UNION ALL SELECT evidence_id FROM multi_domain_observation_evidence`);
    await v2.run();

    const idsAfter = new Set((await rows<{ id: string }>(db, `
      SELECT observation_id AS id FROM multi_domain_observations UNION ALL SELECT revision_id FROM multi_domain_observation_revisions
      UNION ALL SELECT evidence_id FROM multi_domain_observation_evidence`)).map(r => r.id));
    for (const { id } of idsBefore) expect(idsAfter.has(id)).toBe(true);

    const old = (await homes('v7-subject-memory@1'))['personal-1'];
    expect(old).toMatchObject({ domain: 'projects', status: 'archived', archived_by: M2 });
    expect(old.archive_reason).toContain('rehomed to human');
    const [fresh] = await rows<{ domain: string; status: string; written_by: string; content: string }>(db, `
      SELECT o.domain, o.status, r.written_by, r.content
        FROM memory_v7_domain_migration_ledger l
        JOIN multi_domain_observations o ON o.observation_id = l.observation_id
        JOIN multi_domain_observation_revisions r ON r.revision_id = l.revision_id
       WHERE l.migration_version = '${ V2 }' AND l.v7_item_id = 'personal-1'`);
    expect(fresh).toMatchObject({ domain: 'human', status: 'active', written_by: M2 });
    expect(fresh.content).toContain('garage door code');
  });

  // Story: Running the re-home twice never duplicates memory
  // Asked: 2026-12-15 · Source: Product Owner chat, @2 re-home rule
  // Catches: a rerun of @2 inserting or re-archiving rows
  it('inserts nothing on the second run', async() => {
    await v1.run();
    const first = await v2.run();
    expect(metric(first, 'observations_inserted')).toBe(6); // personal, sulla, system, tool, 2 skills
    expect(metric(first, 'v1_observations_archived')).toBe(6);
    const afterFirst = await snapshot();

    const second = await v2.run();
    for (const name of [...INSERT_METRICS, 'v1_observations_archived']) expect(metric(second, name)).toBe(0);
    expect(await snapshot()).toEqual(afterFirst);
  });

  // Story: The @2 rollback returns exactly the @1 state and keeps what the writers saved
  // Asked: 2026-12-15 · Source: Product Owner chat, @2 re-home rule
  // Catches: a rollback that leaves @1 homes archived, leaves @2 rows behind, or deletes a writer's memory
  it('rolls back to the exact @1 state and keeps writer rows', async() => {
    await v1.run();
    const atV1 = await snapshot();
    await v2.run();
    await writerOnlyObservation();

    const result = await v2.rollback();
    expect(metric(result, 'v1_observations_restored')).toBe(6);

    const after = await snapshot() as { observations: { r: { observation_id: string } }[]; revisions: { r: { content: string } }[] };
    const { observations, revisions } = after;
    // Everything except the writer's own row is byte-for-byte the @1 state.
    const writerRevision = revisions.filter(x => x.r.content === 'Writer-only memory.');
    expect(writerRevision).toHaveLength(1);
    expect({
      ...after,
      observations: observations.filter(x => x.r.observation_id !== 'bbbbbbbb-0000-4000-8000-000000000002'),
      revisions: revisions.filter(x => x.r.content !== 'Writer-only memory.'),
    }).toEqual(atV1);
  });

  // Story: A writer's revision on a re-homed memory survives the @2 rollback
  // Asked: 2026-12-15 · Source: Product Owner chat, @2 re-home rule
  // Catches: rollback deleting a revision a live writer added to an @2 observation
  it('keeps an @2 observation a writer revised when rolling back', async() => {
    await v1.run();
    await v2.run();
    const observationId = await writerRevises('personal-1', V2);

    const result = await v2.rollback();
    expect(metric(result, 'observations_retained_for_writer_rows')).toBe(1);

    const kept = await rows<{ content: string; is_current: boolean }>(db, `
      SELECT content, is_current FROM multi_domain_observation_revisions WHERE observation_id = '${ observationId }' AND written_by = 'writer:human'`);
    expect(kept).toEqual([{ content: 'Writer revision.', is_current: true }]);
    const [{ n }] = await rows<{ n: number }>(db, `
      SELECT count(*)::int AS n FROM multi_domain_observations WHERE observation_id = '${ observationId }'`);
    expect(n).toBe(1);
  });

  // Story: A memory a live writer already revised is left where the writer has it
  // Asked: 2026-12-15 · Source: Product Owner chat, @2 re-home rule
  // Catches: @2 archiving or duplicating an @1 observation that a writer has since revised
  it('skips chains a writer touched', async() => {
    await v1.run();
    const observationId = await writerRevises('personal-1', 'v7-subject-memory@1');

    const result = await v2.run();
    expect(metric(result, 'chains skip:writer-touched')).toBe(1);
    expect(metric(result, 'v1_observations_archived')).toBe(5); // the other five still move

    const touched = (await homes('v7-subject-memory@1'))['personal-1'];
    expect(touched).toMatchObject({ domain: 'projects', status: 'active', archived_by: null });
    const [{ n }] = await rows<{ n: number }>(db, `
      SELECT count(*)::int AS n FROM memory_v7_domain_migration_ledger WHERE migration_version = '${ V2 }' AND v7_item_id = 'personal-1'`);
    expect(n).toBe(0);
    const [{ revisions }] = await rows<{ revisions: number }>(db, `
      SELECT count(*)::int AS revisions FROM multi_domain_observation_revisions WHERE observation_id = '${ observationId }'`);
    expect(revisions).toBe(2); // @1 revision + the writer's
  });
});

// Story: The committed @2 psql scripts are exactly what the app's migration renders
// Asked: 2026-12-15 · Source: Product Owner chat, @2 re-home rule
// Catches: someone editing the @2 map or SQL without regenerating sql/v2/*.sql, so operators run stale SQL
describe('V7DomainMigration @2 generated SQL files', () => {
  it('match what V7DomainRehomeSql renders', () => {
    const rendered = V7DomainMigrationSqlFiles.forRehome({ writeFile: () => undefined }).render();
    const directory = path.resolve(__dirname, '../../../memory/migration/sql/v2');
    expect(Object.keys(rendered).sort()).toEqual(['reconcile.sql', 'rollback.sql', 'run.sql']);
    for (const [name, text] of Object.entries(rendered)) {
      expect(readFileSync(path.join(directory, name), 'utf8'), name).toBe(text);
    }
  });
});

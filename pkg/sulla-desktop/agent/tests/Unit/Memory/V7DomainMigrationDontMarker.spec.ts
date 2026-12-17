// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Migration v7-subject-memory@3 (DON'T marker restored) runs its real rendered SQL on a disposable in-process
// Postgres (PGlite), on top of @1/@2 rows written the old way (no marker), seeded with synthetic v7 subject memory.
// Nothing here touches a live database.
//
// Story (asked by Jonathon, Dec 16 2026, v7 code removal epic, B4: "migrated DON'T rules keep their negation"):
// a migrated "don't do X" rule must never read as "do X". Fails if a DON'T item is migrated or corrected without
// its DON'T: marker, if @3 touches anything else (writer edits, other labels, history), if a rerun writes again,
// or if its rollback is not exact.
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
import { V7ItemLabelMap } from '../../../memory/migration/V7ItemLabelMap';
import { V7SubjectDomainMap } from '../../../memory/migration/V7SubjectDomainMap';
import { V7DomainDontMarkerSql } from '../../../memory/migration/Repositories/V7DomainDontMarkerSql';
import { V7DomainMigrationRepository, type V7DomainMigrationDatabase } from '../../../memory/migration/Repositories/V7DomainMigrationRepository';
import { V7DomainMigrationSql } from '../../../memory/migration/Repositories/V7DomainMigrationSql';
import { V7DomainRehomeSql } from '../../../memory/migration/Repositories/V7DomainRehomeSql';
import { V7DomainRoutingSql } from '../../../memory/migration/Repositories/V7DomainRoutingSql';

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0);
const DAY = 86_400_000;
const V1 = 'v7-subject-memory@1';
const V3 = 'v7-subject-memory@3';
const M3 = 'migration:v7-subject-memory@3';
const WRITE_METRICS = ['revisions_inserted', 'revisions_superseded', 'observation_heads_moved', 'evidence_inserted', 'ledger_rows_inserted'];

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

describe('V7DomainMigration @3 DON\'T marker', { timeout: 60_000 }, () => {
  let db: PGlite;
  let fresh1: V7DomainMigration; // @1 as shipped now (marker on)
  let old1: V7DomainMigration; // @1 as it first ran (no marker)
  let old2: V7DomainMigration; // @2 as it first ran (no marker)
  let new2: V7DomainMigration; // @2 as shipped now (marker on)
  let v3: V7DomainMigration;

  const metric = (metrics: { metric: string; value: number }[], name: string) => metrics.find(m => m.metric === name)?.value;

  const legacyPlan = (identity: V7DomainMigrationIdentity, subjects: V7SubjectDomainMap, routing: V7DomainRoutingSql) =>
    new V7DomainMigrationSql(identity, subjects, V7ItemLabelMap.legacy(), routing);

  /** Content of the live head for a v7 item, found through the ledger so a writer's own revision is seen too. */
  async function contentOf(itemId: string): Promise<string> {
    const [row] = await rows<{ content: string }>(db, `
      SELECT r.content FROM memory_v7_domain_migration_ledger l
        JOIN multi_domain_observations o ON o.observation_id = l.observation_id
        JOIN multi_domain_observation_revisions r ON r.revision_id = o.current_revision_id
       WHERE l.v7_item_id = '${ itemId }' AND o.status = 'active'
       ORDER BY l.migration_version DESC LIMIT 1`);
    return row?.content;
  }

  async function snapshot(): Promise<unknown> {
    return {
      observations: await rows(db, 'SELECT to_jsonb(o) AS r FROM multi_domain_observations o ORDER BY observation_id'),
      revisions: await rows(db, 'SELECT to_jsonb(r) AS r FROM multi_domain_observation_revisions r ORDER BY revision_id'),
      evidence: await rows(db, 'SELECT to_jsonb(e) AS r FROM multi_domain_observation_evidence e ORDER BY evidence_id'),
      ledger: await rows(db, 'SELECT to_jsonb(l) AS r FROM memory_v7_domain_migration_ledger l ORDER BY migration_version, v7_item_id'),
    };
  }

  /** A live writer revises the observation a v7 item currently lives in (ledger version = where to look). */
  async function writerRevises(itemId: string, version: string): Promise<void> {
    const home = (await rows<{ observation_id: string; revision_id: string; domain: string }>(db, `
      SELECT l.observation_id, l.revision_id, o.domain FROM memory_v7_domain_migration_ledger l
        JOIN multi_domain_observations o ON o.observation_id = l.observation_id
       WHERE l.migration_version = '${ version }' AND l.v7_item_id = '${ itemId }'`))[0];
    await db.exec(`
      UPDATE multi_domain_observation_revisions SET is_current = FALSE WHERE revision_id = '${ home.revision_id }';
      INSERT INTO multi_domain_observation_revisions
        (revision_id, observation_id, domain, scope, revision_number, content, content_hash, level, source_thread_id, source_conversation_id,
         from_seq, to_seq, evidence, is_current, supersedes_revision_id, written_by)
      VALUES ('aaaaaaaa-0000-4000-8000-000000000003', '${ home.observation_id }', '${ home.domain }', 'global', 9, 'Writer revision.',
        '${ 'e'.repeat(64) }', 'fact', 'thread-live', 'conv-live', 1, 2, 'Writer saw it.', TRUE, '${ home.revision_id }', 'writer:${ home.domain }');
      UPDATE multi_domain_observations SET current_revision_id = 'aaaaaaaa-0000-4000-8000-000000000003' WHERE observation_id = '${ home.observation_id }';
    `);
  }

  beforeAll(async() => {
    db = new PGlite();
    for (const sql of [up0133, up0135, up0170, up0176, up0193, up0198]) await db.exec(sql);
    const database = pgliteDatabase(db);
    const v2Map = V7SubjectDomainMap.v2();
    fresh1 = new V7DomainMigration(new V7DomainMigrationRepository(database));
    old1 = new V7DomainMigration(new V7DomainMigrationRepository(database, legacyPlan(V7DomainMigrationIdentity.CURRENT, new V7SubjectDomainMap(), V7DomainRoutingSql.V1)));
    old2 = new V7DomainMigration(new V7DomainMigrationRepository(database, new V7DomainRehomeSql(
      V7DomainMigrationIdentity.REHOME, V7DomainMigrationIdentity.CURRENT, legacyPlan(V7DomainMigrationIdentity.REHOME, v2Map, V7DomainRoutingSql.V2),
    )), V7DomainMigrationIdentity.REHOME);
    new2 = new V7DomainMigration(new V7DomainMigrationRepository(database, new V7DomainRehomeSql()), V7DomainMigrationIdentity.REHOME);
    v3 = new V7DomainMigration(new V7DomainMigrationRepository(database, new V7DomainDontMarkerSql()), V7DomainMigrationIdentity.DONT_MARKER);
  }, 120_000);

  afterAll(async() => {
    await db.close();
  });

  beforeEach(async() => {
    await db.exec(`
      TRUNCATE memory_v7_domain_migration_ledger, multi_domain_observation_evidence, multi_domain_observation_revisions, multi_domain_observations;
      DELETE FROM subject_memory.items; DELETE FROM subject_memory.subjects;
      INSERT INTO subject_memory.subjects (slug, kind, name) VALUES
        ('global', 'global', 'Global'), ('sulla', 'major', 'Sulla'), ('sulla-desktop', 'project', 'Sulla Desktop');
      INSERT INTO subject_memory.items (id, kind, ptype, text, why, scope, origin, ts) VALUES
        ('dont-scoped', 'policy', 'dont', 'Never send mail without a tap.', 'It was sent twice once.', '{sulla-desktop}', 'user_stated', ${ T0 }),
        ('dont-sulla',  'policy', 'dont', 'Never write to the host home.', NULL, '{sulla}', 'user_stated', ${ T0 + DAY }),
        ('dont-global', 'policy', 'dont', 'Never store secrets in notes.', NULL, '{global}', 'user_stated', ${ T0 + 2 * DAY }),
        ('dont-marked', 'policy', 'dont', 'DON''T: Never skip review.', NULL, '{sulla-desktop}', 'user_stated', ${ T0 + 3 * DAY }),
        ('do-1',        'policy', 'do', 'Open a PR before merging.', NULL, '{sulla-desktop}', 'user_stated', ${ T0 + 4 * DAY }),
        ('true-1',      'conclusion', NULL, 'The edge cache holds 4 hours.', NULL, '{sulla-desktop}', 'observed_outcome', ${ T0 + 5 * DAY }),
        ('prefer-1',    'policy', 'preference', 'Keep replies short.', NULL, '{global}', 'user_stated', ${ T0 + 6 * DAY });
    `);
  });

  it('writes the DON\'T marker on fresh @1 rows, never twice, and leaves other labels alone', async() => {
    await fresh1.run();

    expect(await contentOf('dont-scoped')).toContain("(rule): DON'T: Never send mail without a tap.");
    expect(await contentOf('dont-global')).toMatch(/DON'T: Never store secrets in notes\./);
    expect(await contentOf('dont-marked')).not.toContain("DON'T: DON'T:");
    for (const id of ['do-1', 'true-1', 'prefer-1']) expect(await contentOf(id), id).not.toContain("DON'T:");
    expect(await contentOf('do-1')).toContain('Open a PR before merging.');
  });

  it('corrects exactly the unmarked DON\'T heads of old @1 rows and nothing else', async() => {
    await old1.run();
    expect(await contentOf('dont-scoped')).not.toContain("DON'T:"); // the old rendering lost the negation
    const updatedBefore = await rows(db, 'SELECT observation_id, updated_at FROM multi_domain_observations ORDER BY observation_id');
    await writerRevises('dont-sulla', V1);
    const before = await snapshot();

    const result = await v3.run();
    expect(metric(result, 'revisions_superseded')).toBe(2); // dont-scoped + dont-global; dont-sulla (writer) and dont-marked (already marked) stay
    expect(metric(result, 'revisions_inserted')).toBe(2);
    expect(metric(result, 'evidence_inserted')).toBe(2);
    expect(metric(result, 'ledger_rows_inserted')).toBe(2);

    expect(await contentOf('dont-scoped')).toContain("(rule): DON'T: Never send mail without a tap.");
    expect(await contentOf('dont-global')).toContain("DON'T: Never store secrets in notes.");
    expect(await contentOf('dont-sulla')).toBe('Writer revision.');
    expect(await contentOf('dont-marked')).not.toContain("DON'T: DON'T:");
    for (const id of ['do-1', 'true-1', 'prefer-1']) expect(await contentOf(id), id).not.toContain("DON'T:");

    const corrected = await rows<{ written_by: string; supersede_reason: string; supersedes_revision_id: string | null; is_current: boolean }>(db, `
      SELECT r.written_by, r.supersede_reason, r.supersedes_revision_id, r.is_current
        FROM multi_domain_observation_revisions r WHERE r.written_by = '${ M3 }'`);
    expect(corrected).toHaveLength(2);
    for (const row of corrected) {
      expect(row).toMatchObject({ written_by: M3, is_current: true, supersede_reason: "v7 migration: DON'T marker restored" });
      expect(row.supersedes_revision_id).not.toBeNull();
    }
    const [{ n }] = await rows<{ n: number }>(db, `SELECT count(*)::int AS n FROM memory_v7_domain_migration_ledger WHERE migration_version = '${ V3 }'`);
    expect(n).toBe(2);
    // The corrected rows keep their history: the old revisions are still there, no longer current, and the heads moved.
    const history = await rows<{ is_current: boolean }>(db, `SELECT is_current FROM multi_domain_observation_revisions WHERE source_thread_id = 'v7:dont-scoped' ORDER BY revision_number`);
    expect(history.map(row => row.is_current)).toEqual([false, true]);
    expect(await rows(db, 'SELECT observation_id, updated_at FROM multi_domain_observations ORDER BY observation_id')).toEqual(updatedBefore);
    expect((before as { revisions: unknown[] }).revisions.length).toBe(7 + 1); // 7 migrated + the writer's revision
  });

  it('writes nothing on a rerun and reconciles clean', async() => {
    await old1.run();
    await v3.run();
    const afterFirst = await snapshot();

    const second = await v3.run();
    for (const name of WRITE_METRICS) expect(metric(second, name), name).toBe(0);
    expect(await snapshot()).toEqual(afterFirst);
    expect(await v3.reconcile()).toMatch(/still missing the marker \[0 after run\] \| 0 \|/);
  });

  it('rolls back exactly, can be run again, and keeps an @3 row a writer has since revised', async() => {
    await old1.run();
    const atOld = await snapshot();
    await v3.run();

    await v3.rollback();
    expect(await snapshot()).toEqual(atOld);
    expect(metric(await v3.run(), 'revisions_superseded')).toBe(3); // all three unmarked heads again

    await writerRevises('dont-scoped', V3);
    const result = await v3.rollback();
    expect(metric(result, 'retained_for_writer_rows')).toBe(1);
    expect(metric(result, 'revisions_restored_as_current')).toBe(2);
    expect(await contentOf('dont-scoped')).toBe('Writer revision.');
  });

  it('refuses to roll @1 or @2 back while @3 rows exist', async() => {
    await old1.run();
    await old2.run();
    await v3.run();

    await expect(old2.rollback()).rejects.toThrow(/Refusing to roll back/);
    await expect(old1.rollback()).rejects.toThrow(/Refusing to roll back/);

    await v3.rollback();
    await expect(old2.rollback()).resolves.toBeDefined();
    await expect(old1.rollback()).resolves.toBeDefined();
  });

  it('corrects the active @2 home when @1 and @2 both ran without the marker', async() => {
    await old1.run();
    await old2.run(); // dont-sulla moves projects -> environment
    const [home] = await rows<{ domain: string }>(db, `
      SELECT o.domain FROM multi_domain_observation_revisions r JOIN multi_domain_observations o ON o.current_revision_id = r.revision_id
       WHERE o.status = 'active' AND r.source_thread_id = 'v7:dont-sulla'`);
    expect(home.domain).toBe('environment');

    await v3.run();
    expect(await contentOf('dont-sulla')).toContain("DON'T: Never write to the host home.");
    const [{ n }] = await rows<{ n: number }>(db, `
      SELECT count(*)::int AS n FROM multi_domain_observations o JOIN multi_domain_observation_revisions r ON r.revision_id = o.current_revision_id
       WHERE o.status = 'active' AND r.source_thread_id = 'v7:dont-sulla'`);
    expect(n).toBe(1); // one live observation for the item, not a duplicate
  });

  it('keeps the marker when @2 re-homes a chain that @3 already corrected', async() => {
    await old1.run();
    await v3.run();
    await new2.run();

    expect(await contentOf('dont-sulla')).toContain("DON'T: Never write to the host home.");
    expect(await contentOf('dont-scoped')).toContain("DON'T: Never send mail without a tap.");
    const second = await v3.run();
    expect(metric(second, 'revisions_superseded')).toBe(0);
  });
});

// Story: the committed @3 psql scripts are exactly what the app's migration renders (operators run the files)
describe("V7DomainMigration @3 DON'T marker generated SQL files", () => {
  it('match what V7DomainDontMarkerSql renders', () => {
    const rendered = V7DomainMigrationSqlFiles.forDontMarker({ writeFile: () => undefined }).render();
    const directory = path.resolve(__dirname, '../../../memory/migration/sql/v3');
    expect(Object.keys(rendered).sort()).toEqual(['reconcile.sql', 'rollback.sql', 'run.sql']);
    for (const [name, text] of Object.entries(rendered)) {
      expect(readFileSync(path.join(directory, name), 'utf8'), name).toBe(text);
    }
  });
});

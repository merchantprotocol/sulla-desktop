// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Migration v7-subject-memory@4 (v7 learned skills -> skills domain) runs its real rendered SQL on a disposable
// in-process Postgres (PGlite), seeded with synthetic v7 skills. Nothing here touches a live database.
//
// Story (asked by Jonathon, Dec 16 2026, v7 code removal epic, B5, PR #4059: "create a memory skills domain and
// migrate the skills there"): every learned v7 skill, with its full version history, keeps being recallable from
// the skills domain after v7 is gone; seeded and pack skills are not copied; a rerun writes nothing; rollback is exact.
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
import { V7DomainLearnedSkillsSql } from '../../../memory/migration/Repositories/V7DomainLearnedSkillsSql';
import { V7DomainMigrationRepository, type V7DomainMigrationDatabase } from '../../../memory/migration/Repositories/V7DomainMigrationRepository';

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0);
const DAY = 86_400_000;
const M4 = 'migration:v7-subject-memory@4';
const WRITE_METRICS = ['observations_inserted', 'revisions_inserted', 'evidence_inserted', 'ledger_rows_inserted'];
const LONG_BODY = `Step list. ${ 'Run the checklist and report the result. '.repeat(66) }END-OF-BODY`; // ~2,800 chars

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

describe('V7DomainMigration @4 learned skills -> skills domain', { timeout: 60_000 }, () => {
  let db: PGlite;
  let v1: V7DomainMigration;
  let v4: V7DomainMigration;

  const metric = (metrics: { metric: string; value: number }[], name: string) => metrics.find(m => m.metric === name)?.value;

  const skillsSnapshot = () => rows(db, 'SELECT to_jsonb(k) AS r FROM subject_memory.skills k ORDER BY slug, version_ts');
  const nonM4Snapshot = async() => ({
    observations: await rows(db, `SELECT to_jsonb(o) AS r FROM multi_domain_observations o WHERE o.domain <> 'skills' ORDER BY observation_id`),
    revisions: await rows(db, `SELECT to_jsonb(r) AS r FROM multi_domain_observation_revisions r WHERE r.written_by NOT IN ('${ M4 }', 'writer:skills') ORDER BY revision_id`),
    evidence: await rows(db, `SELECT to_jsonb(e) AS r FROM multi_domain_observation_evidence e WHERE e.written_by <> '${ M4 }' ORDER BY evidence_id`),
    ledger: await rows(db, `SELECT to_jsonb(l) AS r FROM memory_v7_domain_migration_ledger l WHERE l.migration_version <> 'v7-subject-memory@4' ORDER BY migration_version, v7_item_id`),
  });
  const fullSnapshot = async() => ({
    ...(await nonM4Snapshot()),
    all: await rows(db, 'SELECT to_jsonb(o) AS r FROM multi_domain_observations o ORDER BY observation_id'),
    allRevisions: await rows(db, 'SELECT to_jsonb(r) AS r FROM multi_domain_observation_revisions r ORDER BY revision_id'),
    allEvidence: await rows(db, 'SELECT to_jsonb(e) AS r FROM multi_domain_observation_evidence e ORDER BY evidence_id'),
    allLedger: await rows(db, 'SELECT to_jsonb(l) AS r FROM memory_v7_domain_migration_ledger l ORDER BY migration_version, v7_item_id'),
  });

  async function headOf(slug: string) {
    return (await rows<{ content: string; status: string; revision_number: number; observation_id: string; domain: string }>(db, `
      SELECT r.content, o.status, r.revision_number, o.observation_id, o.domain FROM multi_domain_observations o
        JOIN multi_domain_observation_revisions r ON r.revision_id = o.current_revision_id
       WHERE o.observation_id = (SELECT l.observation_id FROM memory_v7_domain_migration_ledger l WHERE l.v7_item_id LIKE 'skill:${ slug }@%' LIMIT 1)`))[0];
  }

  /** A live writer revises the observation a migrated skill lives in. */
  async function writerRevises(slug: string): Promise<void> {
    const home = await headOf(slug);
    const [cur] = await rows<{ revision_id: string }>(db, `SELECT current_revision_id AS revision_id FROM multi_domain_observations WHERE observation_id = '${ home.observation_id }'`);
    await db.exec(`
      UPDATE multi_domain_observation_revisions SET is_current = FALSE WHERE revision_id = '${ cur.revision_id }';
      INSERT INTO multi_domain_observation_revisions
        (revision_id, observation_id, domain, scope, revision_number, content, content_hash, level, source_thread_id, source_conversation_id,
         from_seq, to_seq, evidence, is_current, supersedes_revision_id, written_by)
      VALUES ('aaaaaaaa-0000-4000-8000-000000000004', '${ home.observation_id }', 'skills', 'global', 99, 'Writer skill revision.',
        '${ 'e'.repeat(64) }', 'fact', 'thread-live', 'conv-live', 1, 2, 'Writer saw it.', TRUE, '${ cur.revision_id }', 'writer:skills');
      UPDATE multi_domain_observations SET current_revision_id = 'aaaaaaaa-0000-4000-8000-000000000004' WHERE observation_id = '${ home.observation_id }';
    `);
  }

  beforeAll(async() => {
    db = new PGlite();
    for (const sql of [up0133, up0135, up0170, up0176, up0193, up0198]) await db.exec(sql);
    const database = pgliteDatabase(db);
    v1 = new V7DomainMigration(new V7DomainMigrationRepository(database));
    v4 = new V7DomainMigration(new V7DomainMigrationRepository(database, new V7DomainLearnedSkillsSql()), V7DomainMigrationIdentity.LEARNED_SKILLS);
  }, 120_000);

  afterAll(async() => {
    await db.close();
  });

  beforeEach(async() => {
    await db.exec(`
      TRUNCATE memory_v7_domain_migration_ledger, multi_domain_observation_evidence, multi_domain_observation_revisions, multi_domain_observations;
      DELETE FROM subject_memory.skills; DELETE FROM subject_memory.items; DELETE FROM subject_memory.subjects;
      INSERT INTO subject_memory.subjects (slug, kind, name) VALUES ('global', 'global', 'Global'), ('sulla-desktop', 'project', 'Sulla Desktop');
      INSERT INTO subject_memory.items (id, kind, ptype, text, why, scope, origin, ts) VALUES
        ('do-1', 'policy', 'do', 'Open a PR before merging.', NULL, '{sulla-desktop}', 'user_stated', ${ T0 });
      INSERT INTO subject_memory.skills (slug, version_ts, label, trigger_when, trigger_actions, trigger_phrases, body, scope, strength, status, worker, changed_by, change_reason) VALUES
        ('alpha', ${ T0 }, 'Alpha v1', 'when alpha runs', '{a1}', '{p1}', 'alpha body one', '{global}', 1, 'active', 'dreamer', 'dreamer', 'first draft'),
        ('alpha', ${ T0 + DAY }, 'Alpha v2', 'when alpha runs', '{a1}', '{p1}', 'alpha body two', '{global}', 2, 'active', 'dreamer', 'dreamer', 'tightened'),
        ('alpha', ${ T0 + 2 * DAY }, 'Alpha v3', 'when alpha runs', '{a1,a2}', '{p1,p2}', '${ LONG_BODY }', '{sulla-desktop}', 3, 'active', 'dreamer', 'memory-edit', 'added steps'),
        ('beta',  ${ T0 }, 'Beta v1', 'when beta runs', '{}', '{}', 'beta body one', '{global}', 1, 'active', 'dreamer', NULL, NULL),
        ('beta',  ${ T0 + DAY }, 'Beta v2', 'when beta runs', '{}', '{}', 'beta body two', '{global}', 1, 'retired', 'dreamer', 'memory-edit', 'obsolete'),
        ('gamma', ${ T0 }, 'Gamma', 'when gamma runs', '{}', '{}', 'gamma body', '{global}', 1, 'active', NULL, NULL, NULL),
        ('seeded', ${ T0 }, 'Seeded v1', 'seed', '{}', '{}', 'seeded body one', '{global}', 1, 'active', 'memory-seed', NULL, NULL),
        ('seeded', ${ T0 + DAY }, 'Seeded v2', 'seed', '{}', '{}', 'seeded body two', '{global}', 1, 'active', 'memory-seed', NULL, NULL),
        ('packed', ${ T0 }, 'Packed', 'pack', '{}', '{}', 'packed body', '{global}', 1, 'active', 'memory-pack:starter', NULL, NULL);
    `);
  });

  // Story: Jonathon's learned skills (and each earlier version) survive into the skills domain, bodies whole
  // Asked: Dec 16 2026 · Source: v7 removal epic brief (B5, PR #4059)
  // Catches: a skill, a version, or part of a body not copied; seeded/pack skills copied; wrong head; lost retirement
  it('copies each learned slug once, each version as a revision with evidence, newest is the head, bodies whole', async() => {
    const result = await v4.run();
    expect(metric(result, 'observations_inserted')).toBe(3);
    expect(metric(result, 'revisions_inserted')).toBe(6);
    expect(metric(result, 'evidence_inserted')).toBe(6);
    expect(metric(result, 'ledger_rows_inserted')).toBe(6);

    const observations = await rows<{ slug: string }>(db, `
      SELECT replace(r.source_thread_id, 'v7-skill:', '') AS slug FROM multi_domain_observations o
        JOIN multi_domain_observation_revisions r ON r.observation_id = o.observation_id
       WHERE o.domain = 'skills' GROUP BY o.observation_id, r.source_thread_id ORDER BY 1`);
    expect(observations.map(row => row.slug)).toEqual(['alpha', 'beta', 'gamma']); // one observation per slug, no seed/pack
    expect(await rows(db, `SELECT 1 FROM multi_domain_observation_revisions WHERE content LIKE '%seeded body%' OR content LIKE '%packed body%'`)).toHaveLength(0);

    const alpha = await headOf('alpha');
    expect(alpha).toMatchObject({ domain: 'skills', status: 'active', revision_number: 3 });
    expect(alpha.content).toContain('Skill alpha: Alpha v3');
    expect(alpha.content).toContain(LONG_BODY); // full body, not an excerpt
    expect(alpha.content.length).toBeGreaterThan(2_800);

    const chain = await rows<{ revision_number: number; is_current: boolean; content: string; supersedes_revision_id: string | null }>(db, `
      SELECT r.revision_number, r.is_current, r.content, r.supersedes_revision_id FROM multi_domain_observation_revisions r
       WHERE r.source_thread_id = 'v7-skill:alpha' ORDER BY r.revision_number`);
    expect(chain.map(row => row.is_current)).toEqual([false, false, true]);
    expect(chain[0].content).toContain('alpha body one');
    expect(chain[1].content).toContain('alpha body two');
    expect(chain[0].supersedes_revision_id).toBeNull();
    expect(chain[2].supersedes_revision_id).not.toBeNull();

    const evidencePerRevision = await rows<{ n: number }>(db, `
      SELECT count(*)::int AS n FROM multi_domain_observation_evidence e JOIN multi_domain_observation_revisions r ON r.revision_id = e.revision_id
       WHERE r.source_thread_id = 'v7-skill:alpha' GROUP BY r.revision_id`);
    expect(evidencePerRevision.map(row => row.n)).toEqual([1, 1, 1]);

    const beta = await headOf('beta'); // its newest v7 version is retired
    expect(beta.status).toBe('archived');
    expect(beta.content).toContain('beta body two');
    expect((await headOf('gamma')).status).toBe('active'); // a skill with no worker is still a learned skill

    const ledger = await rows<{ v7_item_id: string; target_domain: string }>(db, `SELECT v7_item_id, target_domain FROM memory_v7_domain_migration_ledger WHERE migration_version = 'v7-subject-memory@4' ORDER BY v7_item_id`);
    expect(ledger).toHaveLength(6);
    expect(new Set(ledger.map(row => row.target_domain))).toEqual(new Set(['skills']));
  });

  // Story: running the skills migration again never duplicates a skill
  // Asked: Dec 16 2026 · Source: v7 removal epic brief (B5, PR #4059)
  // Catches: a rerun inserting second observations, revisions or ledger rows
  it('writes nothing on a rerun', async() => {
    await v4.run();
    const afterFirst = await fullSnapshot();
    const second = await v4.run();
    for (const name of WRITE_METRICS) expect(metric(second, name), name).toBe(0);
    expect(await fullSnapshot()).toEqual(afterFirst);
  });

  // Story: rolling the skills copy back removes only what @4 wrote
  // Asked: Dec 16 2026 · Source: v7 removal epic brief (B5, PR #4059)
  // Catches: rollback deleting @1 rows, v7 tables, or a live writer's revision of a migrated skill
  it('rolls back exactly the @4 rows, keeps a skill a writer revised, leaves @1 rows and v7 tables alone', async() => {
    await v1.run();
    const atOne = await nonM4Snapshot();
    const v7Skills = await skillsSnapshot();
    const v7Items = await rows(db, 'SELECT to_jsonb(i) AS r FROM subject_memory.items i ORDER BY id');
    expect((atOne.ledger).length).toBeGreaterThan(0);

    await v4.run();
    await v4.rollback();
    expect(await nonM4Snapshot()).toEqual(atOne);
    expect(await rows(db, `SELECT 1 FROM multi_domain_observations WHERE domain = 'skills'`)).toHaveLength(0);
    expect(await rows(db, `SELECT 1 FROM memory_v7_domain_migration_ledger WHERE migration_version = 'v7-subject-memory@4'`)).toHaveLength(0);
    expect(await skillsSnapshot()).toEqual(v7Skills);
    expect(await rows(db, 'SELECT to_jsonb(i) AS r FROM subject_memory.items i ORDER BY id')).toEqual(v7Items);

    await v4.run(); // can be run again after a rollback
    await writerRevises('alpha');
    const result = await v4.rollback();
    expect(metric(result, 'observations_retained_for_writer_rows')).toBe(1);
    expect((await headOf('alpha')).content).toBe('Writer skill revision.');
    expect(await rows(db, `SELECT 1 FROM memory_v7_domain_migration_ledger WHERE migration_version = 'v7-subject-memory@4'`)).toHaveLength(3); // alpha's 3 versions stay
    expect(await headOf('beta')).toBeUndefined(); // untouched skills are gone
    expect(await headOf('gamma')).toBeUndefined();
    expect(await nonM4Snapshot()).toEqual(atOne);
  });

  // Story: the operator's reconcile report shows the skills copy is complete and consistent
  // Asked: Dec 16 2026 · Source: v7 removal epic brief (B5, PR #4059)
  // Catches: a missing version/ledger row or content mismatch going unreported
  it('reconciles with 0 integrity problems after a run, and reports problems when a revision is damaged', async() => {
    await v4.run();
    const report = await v4.reconcile();
    const checks = report.split('\n').filter(line => /\[0[^\]]*\] \|/.test(line));
    expect(checks.length).toBeGreaterThanOrEqual(7);
    for (const line of checks) expect(line, line).toMatch(/\| 0 \|$/);
    expect(report).toMatch(/learned skills \(slugs -> observations\) \| 3 \| 3 \|/);
    expect(report).toMatch(/learned skill versions \(-> revisions \/ ledger rows\) \| 6 \| 6 \|/);

    await db.exec(`UPDATE multi_domain_observation_revisions SET content = 'damaged' WHERE source_thread_id = 'v7-skill:gamma'`);
    expect(await v4.reconcile()).toMatch(/content differs from the v7 version \[0\] \| 1 \|/);
  });

  // Story: operators run the committed psql files, which must be the rehearsed SQL
  // Asked: Dec 16 2026 · Source: v7 removal epic brief (B5, PR #4059)
  // Catches: committed sql/v4 files drifting from what the app renders
  it('committed sql/v4 files match what V7DomainLearnedSkillsSql renders', () => {
    const rendered = V7DomainMigrationSqlFiles.forLearnedSkills({ writeFile: () => undefined }).render();
    const directory = path.resolve(__dirname, '../../../memory/migration/sql/v4');
    for (const [name, text] of Object.entries(rendered)) expect(readFileSync(path.join(directory, name), 'utf8'), name).toBe(text);
  });
});

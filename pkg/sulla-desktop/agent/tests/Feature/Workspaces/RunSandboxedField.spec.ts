// SPDX-License-Identifier: GPL-2.0-or-later
// Real schema (Desktop migrations on in-process PGlite), synthetic rows only.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';

const boundary = vi.hoisted(() => ({ db: undefined as any }));
vi.mock('../../../database/PostgresClient', () => ({
  postgresClient: {
    query:    (sql: string, params?: unknown[]) => boundary.db.query(sql, params),
    queryAll: (sql: string, params?: unknown[]) => boundary.db.query(sql, params),
    queryOne: async(sql: string, params?: unknown[]) => (await boundary.db.query(sql, params))[0] ?? null,
  },
}));
vi.mock('../../../database/RedisClient', () => ({ redisClient: { getClient: () => undefined } }));

const { migrationsRegistry } = await import('../../../database/migrations');
const { AgentDefinitionModel } = await import('../../../database/models/AgentDefinitionModel');
const { validateAgentEditorCreateInput, validateAgentEditorPatch } = await import('../../../../main/agentEditorContract');
const { configYamlAgentPackage } = await import('../../../../main/marketplace/agentPackageManifest');

const pg = new PGlite();
const noAnnounce = { announce: () => undefined } as any;
const query = async(sql: string, params?: unknown[]) => {
  if (params?.length) { const r = await pg.query(sql, params as any[]); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length } }
  const r = (await pg.exec(sql)).at(-1);
  return { rows: r?.rows ?? [], rowCount: r?.affectedRows ?? 0 };
};
let migrationFailures: string[] = [];

beforeAll(async() => {
  boundary.db = { query: async(sql: string, params?: unknown[]) => (await query(sql, params)).rows };
  for (const migration of migrationsRegistry) {
    const transactional = !('transactional' in migration && migration.transactional === false);
    if (transactional) await pg.exec('BEGIN');
    try {
      if (typeof migration.up === 'function') await migration.up({ query } as any);
      else await pg.exec(migration.up);
      if (transactional) await pg.exec('COMMIT');
    } catch (error) {
      if (transactional) await pg.exec('ROLLBACK');
      migrationFailures.push(`${ migration.name }: ${ String(error).slice(0, 80) }`);
    }
  }
}, 120_000);
afterAll(async() => { await pg.close() });

const input = (slug: string, extra: object = {}) => ({ slug, name: slug, systemPrompt: 'Synthetic.', ...extra });

describe('"Run sandboxed" on an agent definition', () => {
  // Story: An agent can be marked "Run sandboxed"; unmarked agents default to shared, and the choice survives save and load
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (Change 1, 9:08 PM)
  // Catches: the flag lost on save, defaulting to true, or the migration not applying
  it('defaults to false, saves true, and can be changed back', async() => {
    expect(migrationFailures.filter(f => /sandbox/i.test(f))).toEqual([]);
    const plain = await AgentDefinitionModel.create(input('plain') as any, noAnnounce);
    expect(plain.run_sandboxed).toBe(false);
    const boxed = await AgentDefinitionModel.create(input('boxed', { runSandboxed: true }) as any, noAnnounce);
    expect(boxed.run_sandboxed).toBe(true);
    expect((await AgentDefinitionModel.get(boxed.id))?.run_sandboxed).toBe(true);
    const changed = await AgentDefinitionModel.update(boxed.id, { runSandboxed: false }, undefined, noAnnounce);
    expect(changed?.run_sandboxed).toBe(false);
    expect((await AgentDefinitionModel.get(plain.id))?.run_sandboxed).toBe(false);
  });

  // Story: The editor's save request carries "Run sandboxed" and rejects junk
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (Change 1)
  // Catches: a string like "false" being accepted as truthy, or the field being dropped from create/patch
  it('is accepted as a boolean by the editor contract and refuses non-booleans', () => {
    expect(validateAgentEditorCreateInput({ slug: 'a', name: 'A', prompt: 'p', runSandboxed: true }).runSandboxed).toBe(true);
    expect(validateAgentEditorPatch({ runSandboxed: false }).patch.runSandboxed).toBe(false);
    expect(() => validateAgentEditorPatch({ runSandboxed: 'false' })).toThrow();
  });

  // Story: Exporting an agent (Use Case config.yaml) keeps "Run sandboxed"
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (Change 1: save/load/export round-trips)
  // Catches: export dropping the flag, or writing it when nobody set it
  it('is written to config.yaml when set and left out when not', () => {
    const read = (runtime: object, spec: object = {}) =>
      yaml.parse(configYamlAgentPackage({ metadata: { title: 'A' }, spec: { prompt: 'p', ...spec } }, runtime)['config.yaml']);
    expect(read({ runSandboxed: true }).runSandboxed).toBe(true);
    expect(read({ runSandboxed: false }, { runSandboxed: false }).runSandboxed).toBe(false);
    expect(read({}).runSandboxed).toBeUndefined();
  });
});

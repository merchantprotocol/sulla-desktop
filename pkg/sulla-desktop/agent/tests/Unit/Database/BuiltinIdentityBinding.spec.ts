// SPDX-License-Identifier: GPL-2.0-or-later
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { BuiltinAgentHasher, getBuiltinAgentSpecs, renderBuiltinAgent } from '@pkg/agent/builtinAgents';
import { decideBuiltinSeedAction } from '@pkg/agent/builtinAgents/seedBuiltinAgents';
import { down, up } from '@pkg/agent/database/migrations/0174_builtin_agent_identities';
import { rowToDefinition } from '@pkg/agent/database/models/AgentDefinitionModel';
import { captureWorkerRoute } from '@pkg/agent/languagemodels/workerModelBindings';

import type { PoolClient } from 'pg';
import type { BuiltinAgentSpec, BuiltinManagedContent } from '@pkg/agent/builtinAgents';

let db: PGlite;
let seedFixture: BuiltinIdentitySeedFixture;
const owned = { agentId: 'stable', revision: 7, editToken: 'edit', candidates: [{ provider: 'codex', model: 'example' }], connections: { codex: 'approved' } };
const other = { ...owned, agentId: 'other' };
const inheritance = { agentId: 'stable', revision: 2 };

beforeAll(async() => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE agent_definitions(
      id text PRIMARY KEY, slug text UNIQUE, name text, is_builtin boolean, can_call text[], builtin_hash text,
      description text DEFAULT '', system_prompt text DEFAULT '', prompt_content text DEFAULT '', soul_content text DEFAULT '', goals_content text DEFAULT '',
      prompt_files jsonb DEFAULT '{}', allowed_tools text[] DEFAULT '{}', skill_refs text[] DEFAULT '{}', routine_refs text[] DEFAULT '{}', config jsonb DEFAULT '{}',
      when_to_call text DEFAULT '', when_not_to_call text DEFAULT '', send text DEFAULT '', returns text DEFAULT '', cost_tier text, agent_awareness boolean DEFAULT true
    );
    CREATE TABLE agent_builtin_seed_ledger(slug text PRIMARY KEY, first_seen_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE sulla_settings(property text PRIMARY KEY, value text);
    CREATE TABLE sulla_migrations(name text PRIMARY KEY);
  `);
  seedFixture = new BuiltinIdentitySeedFixture(db);
});
afterAll(async() => db?.close());
beforeEach(async() => {
  await db.exec(`
    DROP TABLE IF EXISTS agent_builtin_identity_0174_provenance;
    TRUNCATE agent_definitions, agent_builtin_seed_ledger, sulla_settings, sulla_migrations;
    INSERT INTO agent_definitions (id,slug,name,is_builtin,can_call,builtin_hash) VALUES ('stable','opus-worker','Opus Worker',true,'{}',null),
      ('other','custom','Custom',false,'{opus-worker,haiku-worker}',null), ('movable','haiku-worker','Haiku Worker',true,'{}',null);
    INSERT INTO agent_builtin_seed_ledger VALUES ('sonnet-worker');
    INSERT INTO sulla_settings VALUES ('defaultAgentId','opus-worker'),
      ('modelDefaults','{"chat":{"kind":"agent","agentId":"opus-worker"},"heartbeat":{"kind":"agent","agentId":"haiku-worker"}}'),
      ('productOwnerWorkflow.chat.mockup','{"agentSlug":"opus-worker","agentId":"stable"}');
    INSERT INTO sulla_migrations VALUES ('0170_another_migration');
  `);
});

const migrate = () => db.transaction(async tx => {
  await up(tx as unknown as PoolClient);
  await tx.query("INSERT INTO sulla_migrations VALUES ('0174_builtin_agent_identities') ON CONFLICT (name) DO NOTHING");
});
const rollback = () => db.transaction(tx => down(tx as unknown as PoolClient));
const setMaps = (maps: object) => db.query("INSERT INTO sulla_settings VALUES ('modelRouting',$1)", [JSON.stringify(maps)]);

class BuiltinIdentitySeedFixture {
  constructor(private readonly client: PGlite) {}

  async migrateAndApplyCurrentSeed(): Promise<{ previous: BuiltinManagedContent; current: BuiltinManagedContent }> {
    await this.client.query("INSERT INTO sulla_settings VALUES ('modelRouting',$1)", [JSON.stringify({})]);
    const currentSpec = this.shippedAdvisor();
    const previous = renderBuiltinAgent(this.pre2939Advisor(currentSpec));
    const current = renderBuiltinAgent(currentSpec);
    await this.writeManagedContent('stable', 'opus-worker', previous, BuiltinAgentHasher.hashManagedContent(previous));
    await this.client.query("INSERT INTO agent_builtin_seed_ledger (slug) VALUES ('opus-worker') ON CONFLICT (slug) DO NOTHING");
    await this.client.transaction(async tx => {
      await up(tx as unknown as PoolClient);
      await tx.query("INSERT INTO sulla_migrations VALUES ('0174_builtin_agent_identities') ON CONFLICT (name) DO NOTHING");
    });

    const migrated = rowToDefinition((await this.client.query('SELECT * FROM agent_definitions WHERE id=$1', ['stable'])).rows[0]);
    expect(decideBuiltinSeedAction(current, migrated, true).kind).toBe('refresh');
    await this.writeManagedContent('stable', 'advisor', current, BuiltinAgentHasher.hashManagedContent(current));
    const seeded = rowToDefinition((await this.client.query('SELECT * FROM agent_definitions WHERE id=$1', ['stable'])).rows[0]);
    expect(seeded.builtin_hash).not.toBe(migrated.builtin_hash);
    expect(BuiltinAgentHasher.hashManagedContent(seeded)).toBe(seeded.builtin_hash);
    return { previous, current };
  }

  private shippedAdvisor(): BuiltinAgentSpec {
    const spec = getBuiltinAgentSpecs().find(agent => agent.slug === 'advisor');
    if (!spec) throw new Error('Expected the shipped advisor agent spec.');
    return spec;
  }

  private pre2939Advisor(spec: BuiltinAgentSpec): BuiltinAgentSpec {
    const description = 'High-capability Claude worker for complex reasoning, deep analysis, multi-step research, architecture, and hard debugging.';
    return {
      ...spec,
      slug: 'opus-worker',
      name: 'Opus Worker',
      description,
      prompt: 'You are the **Opus Worker** — a high-capability Claude agent running in your Preferences model slot spawned by the primary Sulla agent.',
      config: { ...spec.config, name: 'Opus Worker', description },
    };
  }

  private async writeManagedContent(id: string, slug: string, content: BuiltinManagedContent, builtinHash: string): Promise<void> {
    await this.client.query(`UPDATE agent_definitions SET
      slug=$2, name=$3, is_builtin=true, description=$4, system_prompt=$5, prompt_content=$6, soul_content=$7, goals_content=$8,
      prompt_files=$9::jsonb, allowed_tools=$10::text[], skill_refs=$11::text[], routine_refs=$12::text[], config=$13::jsonb,
      when_to_call=$14, when_not_to_call=$15, send=$16, returns=$17, cost_tier=$18, can_call=$19::text[], agent_awareness=$20, builtin_hash=$21
      WHERE id=$1`, [id, slug, content.name, content.description, content.system_prompt, content.prompt_content, content.soul_content, content.goals_content,
      JSON.stringify(content.prompt_files), content.allowed_tools, content.skill_refs, content.routine_refs, JSON.stringify(content.config), content.when_to_call,
      content.when_not_to_call, content.send, content.returns, content.cost_tier, content.can_call, content.agent_awareness, builtinHash]);
  }
}
async function snapshot() {
  const defs = (await db.query<{ id: string; slug: string; name: string; can_call: string[]; builtin_hash: string | null }>(
    'SELECT id,slug,name,can_call,builtin_hash FROM agent_definitions ORDER BY id')).rows;
  const settings = Object.fromEntries((await db.query<{ property: string; value: string }>('SELECT * FROM sulla_settings')).rows.map(r => [r.property, r.value]));
  const routing = JSON.parse(settings.modelRouting);
  const stable = defs.find(r => r.id === 'stable')!;
  const route = captureWorkerRoute(stable.slug, stable.id, routing.workerBindings ?? {});
  const seen = (await db.query<{ slug: string }>('SELECT slug FROM agent_builtin_seed_ledger ORDER BY slug')).rows.map(r => r.slug);
  const migrationApplied = (await db.query("SELECT 1 FROM sulla_migrations WHERE name = '0174_builtin_agent_identities'")).rows.length > 0;
  return { defs, settings, stable, routing, route, seen, migrationApplied };
}

it.each([
  { label: 'live pin owner', workerBindings: { 'opus-worker': owned, advisor: other } },
  { label: 'missing owner', workerBindings: { 'opus-worker': owned, advisor: {} } },
  { label: 'empty owner', workerBindings: { 'opus-worker': owned, advisor: { agentId: '' } } },
  { label: 'cross-map inheritance conflict', workerBindings: { 'opus-worker': owned }, workerInheritance: { advisor: other } },
  { label: 'inheritance-only live owner', workerInheritance: { 'opus-worker': inheritance, advisor: other } },
  { label: 'dormant same-ID pin', workerInheritance: { 'opus-worker': inheritance }, workerBindings: { advisor: owned } },
  { label: 'destination without an owned source', workerBindings: { advisor: other } },
])('defers only the unsafe pair: $label', async({ label: _label, ...maps }) => {
  await setMaps(maps);
  const before = await snapshot();
  await migrate();
  const after = await snapshot();
  expect(after.stable).toEqual(before.stable);
  expect(after.route).toEqual(before.route);
  expect(after.routing).toEqual(maps);
  expect(after.settings.defaultAgentId).toBe('opus-worker');
  expect(JSON.parse(after.settings.modelDefaults)).toEqual({ chat: { kind: 'agent', agentId: 'opus-worker' }, heartbeat: { kind: 'agent', agentId: 'lookup' } });
  expect(after.settings['productOwnerWorkflow.chat.mockup']).toBe(before.settings['productOwnerWorkflow.chat.mockup']);
  expect(after.defs).toContainEqual(expect.objectContaining({ id: 'other', can_call: ['opus-worker', 'lookup'] }));
  expect(after.defs).toContainEqual(expect.objectContaining({ id: 'movable', slug: 'lookup' }));
  expect(after.seen).toEqual(expect.arrayContaining(['advisor', 'generalist']));
  await migrate();
  expect(await snapshot()).toEqual(after);
});

it('transfers the complete pin over its live same-owner mapping without taking foreign inheritance', async() => {
  await setMaps({ workerBindings: { 'opus-worker': owned, advisor: { agentId: 'stable' } }, workerInheritance: { 'opus-worker': other } });
  await migrate();
  const after = await snapshot();
  expect(after.stable.slug).toBe('advisor');
  expect(after.route).toMatchObject({ ...owned, slug: 'advisor' });
  expect(after.routing).toEqual({ workerBindings: { advisor: owned }, workerInheritance: { 'opus-worker': other } });
  expect(after.settings.defaultAgentId).toBe('advisor');
  expect(JSON.parse(after.settings['productOwnerWorkflow.chat.mockup']).agentSlug).toBe('advisor');
});

// risk: data integrity
it('restores 0174 identities, bindings, settings, and only its copied seed markers without changing the user agent', async() => {
  const maps = {
    workerBindings: { 'opus-worker': owned },
    workerInheritance: { 'haiku-worker': { agentId: 'movable', revision: 2 } },
  };
  await setMaps(maps);
  await db.query("INSERT INTO agent_builtin_seed_ledger VALUES ('opus-worker'), ('haiku-worker')");
  const stable = (await db.query('SELECT * FROM agent_definitions WHERE id = $1', ['stable'])).rows[0];
  await db.query('UPDATE agent_definitions SET builtin_hash = $2 WHERE id = $1', ['stable', BuiltinAgentHasher.hashManagedContent(rowToDefinition(stable))]);
  const before = await snapshot();

  await migrate();
  const migrated = await snapshot();
  expect(migrated.stable.slug).toBe('advisor');
  expect(migrated.stable.builtin_hash).not.toBe(before.stable.builtin_hash);
  expect(migrated.route).toMatchObject({ ...owned, slug: 'advisor' });
  expect(migrated.routing).toEqual({ workerBindings: { advisor: owned }, workerInheritance: { lookup: { agentId: 'movable', revision: 2 } } });
  expect(migrated.seen).toEqual(expect.arrayContaining(['advisor', 'lookup', 'generalist']));

  await rollback();
  const restored = await snapshot();
  expect(restored.defs).toEqual(before.defs);
  expect(restored.settings).toEqual(before.settings);
  expect(restored.routing).toEqual(maps);
  expect(restored.route).toMatchObject({ ...owned, slug: 'opus-worker' });
  expect(restored.seen).toEqual(['haiku-worker', 'opus-worker', 'sonnet-worker']);
  expect(restored.migrationApplied).toBe(false);
  expect(restored.defs.find(row => row.id === 'other')).toEqual(before.defs.find(row => row.id === 'other'));

  await migrate();
  const reapplied = await snapshot();
  expect(reapplied.defs).toEqual(migrated.defs);
  expect(reapplied.settings).toEqual(migrated.settings);
  expect(reapplied.seen).toEqual(migrated.seen);
  expect(reapplied.migrationApplied).toBe(true);

  await rollback();
  expect((await db.query("SELECT 1 FROM sulla_migrations WHERE name = '0174_builtin_agent_identities'")).rows).toHaveLength(0);
  expect(await snapshot()).toEqual(restored);
});

// risk: data integrity
it('rolls back after the normal boot seeder refreshes a renamed builtin and leaves a coherent old-slug hash', async() => {
  const { previous, current } = await seedFixture.migrateAndApplyCurrentSeed();

  await rollback();

  const restored = rowToDefinition((await db.query('SELECT * FROM agent_definitions WHERE id=$1', ['stable'])).rows[0]);
  expect(restored).toMatchObject({ slug: 'opus-worker', name: previous.name, is_builtin: true });
  expect(restored.description).toBe(current.description);
  expect(restored.prompt_content).toBe(current.prompt_content);
  expect(restored.builtin_hash).toBe(BuiltinAgentHasher.hashManagedContent(restored));
  // A downgraded bundle that still ships the old slug can refresh the preserved managed content.
  expect(decideBuiltinSeedAction(previous, restored, true).kind).toBe('refresh');
});

// risk: user data loss
it('still refuses rollback when a user edits a migration-owned builtin identity after the seed refresh', async() => {
  await seedFixture.migrateAndApplyCurrentSeed();
  await db.query("UPDATE agent_definitions SET name = 'My Advisor' WHERE id = 'stable'");
  const beforeRollback = await snapshot();

  await expect(rollback()).rejects.toThrow('0174 rollback conflict: definition stable changed after the migration.');
  expect(await snapshot()).toEqual(beforeRollback);
});

// risk: user data loss
it('still refuses rollback when a user edits managed prompt content after the seed refresh', async() => {
  await seedFixture.migrateAndApplyCurrentSeed();
  await db.query("UPDATE agent_definitions SET prompt_content = prompt_content || E'\\nUser edit' WHERE id = 'stable'");
  const beforeRollback = await snapshot();

  await expect(rollback()).rejects.toThrow('0174 rollback conflict: definition stable changed after the migration.');
  expect(await snapshot()).toEqual(beforeRollback);
});

it('replaces an orphaned destination owner only with the renamed definition’s complete pin', async() => {
  // risk: a stale owner id can block a built-in migration or donate its dormant pin to the wrong definition.
  await setMaps({ workerBindings: { 'opus-worker': owned, advisor: { agentId: 'deleted' } }, workerInheritance: { 'opus-worker': other } });
  await migrate();
  const after = await snapshot();
  expect(after.stable.slug).toBe('advisor');
  expect(after.route).toMatchObject({ ...owned, slug: 'advisor' });
  expect(after.routing).toEqual({ workerBindings: { advisor: owned }, workerInheritance: { 'opus-worker': other } });
});

// risk: user data loss
it('reverses owned seed markers at PostgreSQL microsecond precision without removing a later marker', async() => {
  await db.exec(`ALTER TABLE agent_builtin_seed_ledger ALTER COLUMN first_seen_at
    SET DEFAULT '2026-11-28T20:00:00.123456Z'::timestamptz`);
  try {
    await db.query("INSERT INTO agent_builtin_seed_ledger (slug) VALUES ('haiku-worker')");
    await migrate();
    await db.query("UPDATE agent_builtin_seed_ledger SET first_seen_at = '2026-11-28T20:00:00.123457Z' WHERE slug = 'lookup'");
    await rollback();
    expect((await db.query<{ slug: string }>('SELECT slug FROM agent_builtin_seed_ledger ORDER BY slug')).rows.map(row => row.slug))
      .toEqual(['haiku-worker', 'lookup', 'sonnet-worker']);
  } finally {
    await db.exec('ALTER TABLE agent_builtin_seed_ledger ALTER COLUMN first_seen_at SET DEFAULT now()');
  }
});

it('preserves existing destination rows/markers and rolls back only changes 0174 owns', async() => {
  await setMaps({});
  await db.query("INSERT INTO agent_definitions (id,slug,name,is_builtin,can_call,builtin_hash) VALUES ('destination','advisor','Custom Advisor',false,'{opus-worker}',null)");
  await db.query("INSERT INTO agent_builtin_seed_ledger (slug) VALUES ('opus-worker'), ('advisor')");
  const before = await snapshot();

  await migrate();
  const migrated = await snapshot();
  expect(migrated.defs.find(row => row.id === 'stable')).toMatchObject({ slug: 'opus-worker', name: 'Opus Worker' });
  expect(migrated.defs.find(row => row.id === 'destination')).toMatchObject({ slug: 'advisor', name: 'Custom Advisor' });
  expect(migrated.seen).toContain('advisor');

  await rollback();
  const restored = await snapshot();
  expect(restored.defs).toEqual(before.defs);
  expect(restored.settings).toEqual(before.settings);
  expect(restored.seen).toEqual(before.seen);
  expect(restored.migrationApplied).toBe(false);
});

// risk: user data loss
it('does not resurrect a built-in deleted after migration and retains its legacy tombstone', async() => {
  await setMaps({});
  await migrate();
  expect((await db.query<{ slug: string }>("SELECT slug FROM agent_definitions WHERE id = 'stable'")).rows[0].slug).toBe('advisor');

  await db.query("DELETE FROM agent_definitions WHERE id = 'stable'");
  await rollback();

  expect((await db.query("SELECT 1 FROM agent_definitions WHERE id = 'stable'")).rows).toHaveLength(0);
  const markers = (await db.query<{ slug: string }>('SELECT slug FROM agent_builtin_seed_ledger ORDER BY slug')).rows.map(row => row.slug);
  expect(markers).toContain('opus-worker');
  expect(markers).not.toContain('advisor');
  expect((await db.query("SELECT 1 FROM sulla_migrations WHERE name = '0174_builtin_agent_identities'")).rows).toHaveLength(0);
});

// risk: data integrity
it('fails closed atomically when the legacy rollback slug is claimed after migration', async() => {
  await setMaps({ workerBindings: { 'opus-worker': owned } });
  await migrate();
  await db.query("INSERT INTO agent_definitions (id,slug,name,is_builtin,can_call,builtin_hash) VALUES ('new-owner','opus-worker','New Owner',false,'{}',null)");
  const beforeRollback = await snapshot();

  await expect(rollback()).rejects.toThrow('0174 rollback conflict: opus-worker is now owned by another definition.');
  expect(await snapshot()).toEqual(beforeRollback);
  expect((await db.query("SELECT name FROM sulla_migrations WHERE name = '0174_builtin_agent_identities'")).rows).toHaveLength(1);
});

// risk: user data loss
it('fails closed without replacing routing changed after 0174', async() => {
  await setMaps({ workerBindings: { 'opus-worker': owned } });
  await migrate();
  await db.query(`UPDATE sulla_settings SET value = $1 WHERE property = 'modelRouting'`, [JSON.stringify({
    workerBindings: { advisor: owned },
    userChoice: { agentId: 'late-owner' },
  })]);
  const beforeRollback = await snapshot();

  await expect(rollback()).rejects.toThrow('0174 rollback conflict: setting modelRouting changed after the migration.');
  expect(await snapshot()).toEqual(beforeRollback);
});

// risk: user data loss
it('reconciles the 0174 marker without undoing a Dev 0170 alias or later user edits', async() => {
  await setMaps({});
  await db.query("UPDATE agent_definitions SET slug = 'advisor', name = 'Dev Advisor' WHERE id = 'stable'");
  await db.query("INSERT INTO agent_builtin_seed_ledger (slug) VALUES ('advisor')");
  await db.query("INSERT INTO sulla_migrations VALUES ('0170_builtin_agent_identities')");
  const devState = await snapshot();
  await migrate();
  expect((await snapshot()).defs).toEqual(devState.defs);

  await db.query("UPDATE agent_definitions SET name = 'User Edited Dev Advisor' WHERE id = 'stable'");
  await db.query("INSERT INTO agent_builtin_seed_ledger (slug) VALUES ('user-created-after-0170')");
  const userState = await snapshot();
  await rollback();

  const restored = await snapshot();
  expect(restored.defs).toEqual(userState.defs);
  expect(restored.seen).toEqual(userState.seen);
  expect(restored.migrationApplied).toBe(false);
  expect((await db.query("SELECT 1 FROM sulla_migrations WHERE name = '0170_builtin_agent_identities'")).rows).toHaveLength(1);
});

// risk: data integrity
it('refuses legacy 0174 installs with no ownership record instead of guessing', async() => {
  await setMaps({});
  await db.query("INSERT INTO sulla_migrations VALUES ('0174_builtin_agent_identities')");
  const before = await snapshot();

  await expect(rollback()).rejects.toThrow('0174 is applied without rollback provenance');
  expect(await snapshot()).toEqual(before);
});

// risk: user data loss
it('keeps user-owned definitions and tombstones created after 0174', async() => {
  await setMaps({});
  await migrate();
  await db.query("INSERT INTO agent_definitions (id,slug,name,is_builtin,can_call,builtin_hash) VALUES ('late-owner','late-custom','Late Custom',false,'{}',null)");
  await db.query("INSERT INTO agent_builtin_seed_ledger (slug) VALUES ('advisor')");

  await rollback();

  expect((await db.query("SELECT id,slug,name FROM agent_definitions WHERE id = 'late-owner'")).rows).toEqual([
    { id: 'late-owner', slug: 'late-custom', name: 'Late Custom' },
  ]);
  expect((await db.query("SELECT 1 FROM agent_builtin_seed_ledger WHERE slug = 'advisor'")).rows).toHaveLength(1);
});

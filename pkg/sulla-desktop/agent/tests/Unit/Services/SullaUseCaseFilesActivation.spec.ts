// SPDX-License-Identifier: GPL-2.0-or-later
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const db = new PGlite();

const f = vi.hoisted(() => ({
  failRegistrations: 1,
  insertParams: [] as any[][],
  insertSql: [] as string[],
  initializedRoutes: [] as any[][],
  routeCreated: false,
}));

vi.mock('electron', () => ({ Notification: { isSupported: () => false } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() } } }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: {
  queryOne: vi.fn(async(sql: string, params: any[] = []) => {
    if (sql.includes('initial_export_completed_at')) return { initial_export_completed_at: 'done' };
    if (sql.includes('use_case_files_export_ledger')) return null;
    return (await db.query(sql, params)).rows[0];
  }),
  query: vi.fn(async() => []),
  getClient: vi.fn(async() => ({
    query: async(sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] };
      throw new Error('Unexpected scan-lock query');
    },
    release: vi.fn(),
  })),
  transaction: vi.fn(async(work: (client: any) => Promise<unknown>) => work({ query: async(sql: string, params: any[] = []) => {
    if (sql.includes('UPDATE agent_definitions SET run_location')) return db.query(sql, params);
    if (!sql.includes('INSERT INTO agent_definitions')) return { rows: [] };
    f.insertParams.push(params);
    f.insertSql.push(sql);
    if (f.failRegistrations > 0) {
      f.failRegistrations--;
      throw new Error('temporary projection failure');
    }
    return db.query(sql, params);
  } })),
} }));
vi.mock('@pkg/agent/database/repositories/UseCaseRemovalRepository', () => ({
  UseCaseRemovalRepository: class { async listRemoved() { return [] } },
}));
vi.mock('@pkg/agent/services/SkillDefinitionService', () => ({
  hashSkillContent: vi.fn(),
  parseSkillMarkdown: vi.fn(),
  splitSkillMarkdown: vi.fn(),
}));
vi.mock('@pkg/agent/memory/MemoryPackLoader', () => ({ installMemoryPackForSkill: vi.fn(), listPacks: async() => [], uninstallPack: vi.fn() }));
vi.mock('@pkg/agent/database/registry/SkillsRegistry', () => ({ skillsRegistry: { invalidate: vi.fn() } }));
vi.mock('@pkg/agent/services/WorkerModelRouting', () => ({ workerModelRouting: {
  reconcilePublishedPackageBinding: vi.fn(async(...args: any[]) => {
    const options = (args[4] ?? {}) as {
      pending?: boolean;
      settlePending?: { editToken: string; revision: number };
      verifyVersion?: () => Promise<void>;
      project?: (client: any) => Promise<void>;
    };
    f.initializedRoutes.push(args);
    if (f.routeCreated) return { outcome: 'unchanged' };
    if (options.project) {
      const { postgresClient } = await import('@pkg/agent/database/PostgresClient');
      await postgresClient.transaction(options.project);
    }
    f.routeCreated = true;
    return { outcome: 'written', written: { editToken: 'created-token', revision: 1 } };
  }),
  pendingPublicationBindings: vi.fn(async(): Promise<{ slug: string; agentId: string; editToken: string; revision: number; fileId: string; versionId: string }[]> => []),
} }));

import { SullaUseCaseFiles } from '@pkg/main/sullaUseCaseFiles';

type PackageRow = { id: string; path: string; published_version_id?: string | null; draft_version_id?: string | null; current_version_id?: string | null };
const defaultPackageRow: PackageRow = { id: 'grok-file', path: 'Use Cases/agents/grok-pr-reviewer/agent.json', published_version_id: 'published-v1', draft_version_id: 'draft-v2' };
const packageRows: PackageRow[] = [{ ...defaultPackageRow }];
const packageText = JSON.stringify({
  apiVersion: 'sulla/v3', kind: 'Agent', manifestVersion: 1,
  metadata: { slug: 'grok-pr-reviewer', title: 'Grok PR Reviewer', description: 'Reviews PRs.', version: '1.0.0' },
  spec: { agentAwareness: false, provider: 'grok', model: 'grok-4.7', prompt: 'Review the approved pull request head.', tools: [], skills: [], routines: [], config: {}, promptFiles: {} },
});
let currentPackageText = packageText;
const versions = new Map<string, string>();
const versionContents = new Map<string, string>();
const versionKey = (fileId: string, versionId: string) => `${ fileId }\0${ versionId }`;

function response(value: unknown): Response { return new Response(JSON.stringify(value), { status: 200 }); }

function request(endpoint: string): Promise<Response> {
  if (endpoint === '/v1/local/system-areas') return Promise.resolve(response([{ id: 'home', systemArea: 'sulla' }]));
  if (endpoint.startsWith('/v1/files?')) return Promise.resolve(response(packageRows));
  const preview = endpoint.match(/^\/v1\/files\/([^/]+)\/preview\?versionId=(.+)$/);
  if (preview) {
    const fileId = decodeURIComponent(preview[1]);
    const versionId = decodeURIComponent(preview[2]);
    const content = versionContents.get(versionKey(fileId, versionId)) ??
      (fileId === 'grok-file' && versionId === 'published-v1' ? currentPackageText : fileId === 'grok-file' ? versions.get(versionId) : undefined);
    if (content !== undefined) return Promise.resolve(new Response(content));
  }
  const detail = endpoint.match(/^\/v1\/files\/([^/?]+)$/);
  if (detail) {
    const row = packageRows.find(candidate => candidate.id === decodeURIComponent(detail[1]));
    if (row) return Promise.resolve(response(row));
  }
  if (endpoint === '/v1/local/system-areas/audit') return Promise.resolve(response({ ok: true }));
  throw new Error(`Unexpected Files request ${ endpoint }`);
}

describe('published legacy agent registration retry', () => {
  beforeAll(async() => {
    await db.exec(`CREATE TABLE use_case_files_export_ledger (
      package_key text PRIMARY KEY, artifact_hash text NOT NULL, anchor_file_id uuid, anchor_version_id uuid,
      completed_at timestamptz, created_at timestamptz NOT NULL DEFAULT NOW(), updated_at timestamptz NOT NULL DEFAULT NOW()
    )`);
    await db.exec(`CREATE TABLE agent_definitions (
      id text PRIMARY KEY, slug text UNIQUE, name text, description text, system_prompt text,
      soul_content text, allowed_tools text[], skill_refs text[], routine_refs text[], model_priority jsonb,
      version text, status text, enabled boolean NOT NULL, config jsonb, prompt_content text,
      goals_content text, prompt_files jsonb, provider text, model text, model_slot text, source_kind text,
      when_to_call text, when_not_to_call text, send text, returns text, cost_tier text, can_call text[],
      front_door boolean, use_case_file_id text, use_case_version_id text, agent_awareness boolean,
      model_choice jsonb, run_location text DEFAULT 'container', user_edited boolean DEFAULT false, updated_at timestamptz
    )`);
  });
  afterAll(async() => { await db.close() });

  beforeEach(async() => {
    await db.exec('TRUNCATE agent_definitions');
    f.failRegistrations = 1;
    f.insertParams = [];
    f.insertSql = [];
    currentPackageText = packageText;
    versions.clear();
    versionContents.clear();
    packageRows.splice(0, packageRows.length, { ...defaultPackageRow });
    f.initializedRoutes = [];
    f.routeCreated = false;
  });

  it('routes the exact approved model before registration and retries a failed projection without caching success', async() => {
    const service = new SullaUseCaseFiles(request);
    await expect(service.scan()).rejects.toThrow('activation will retry');
    expect(f.insertParams).toHaveLength(1);
    expect(f.initializedRoutes).toHaveLength(1);
    expect(f.initializedRoutes[0][0]).toBe('grok-pr-reviewer');
    expect(f.initializedRoutes[0][2]).toEqual({ kind: 'pin', candidates: [{ provider: 'grok', model: 'grok-4.7' }] });
    expect(f.initializedRoutes[0][3]).toEqual({ fileId: 'grok-file', versionId: 'published-v1' });
    expect(f.initializedRoutes[0][1]).toBe(f.insertParams[0][0]);
    expect(f.insertParams[0][1]).toBe('grok-pr-reviewer');
    expect(f.insertParams[0][12]).toBe('grok');
    expect(f.insertParams[0][23]).toBe(false);
    expect(f.routeCreated).toBe(false);
    expect((await db.query('SELECT id FROM agent_definitions')).rows).toEqual([]);

    await service.scan();
    expect(f.insertParams).toHaveLength(2);
    expect(f.insertParams[1][0]).toBe(f.insertParams[0][0]);
    expect(f.initializedRoutes).toHaveLength(2);
    expect(f.initializedRoutes[1][1]).toBe(f.initializedRoutes[0][1]);
    expect((await db.query('SELECT id, source_kind, use_case_file_id FROM agent_definitions')).rows)
      .toEqual([{ id: f.insertParams[0][0], source_kind: 'local', use_case_file_id: 'grok-file' }]);

    await service.scan();
    expect(f.insertParams).toHaveLength(2);
  });

  // Story: Jonathon's unedited pre-epic Marketplace agent becomes live through the Files projection.
  // Asked: 2026-12-10 · Source: MARKETPLACE-INSTALL-IS-APPROVAL-BRIEF.md review fix R2
  // Catches: a legacy Marketplace row blocking projection because its Files ownership columns are empty.
  it('adopts an unedited legacy marketplace agent into the published Files projection', async() => {
    f.failRegistrations = 0;
    await db.exec(`INSERT INTO agent_definitions
      (id,slug,name,enabled,source_kind,user_edited,use_case_file_id,use_case_version_id)
      VALUES ('legacy-id','grok-pr-reviewer','Legacy',TRUE,'marketplace',FALSE,NULL,NULL)`);

    await new SullaUseCaseFiles(request).scan();

    expect((await db.query(`SELECT id,source_kind,use_case_file_id,use_case_version_id FROM agent_definitions WHERE slug='grok-pr-reviewer'`)).rows)
      .toEqual([{ id: 'legacy-id', source_kind: 'local', use_case_file_id: 'grok-file', use_case_version_id: 'published-v1' }]);
  });

  // Story: An owner’s awareness opt-out survives publishing a newer agent package that omits the field.
  // Asked: 2026-12-09 · Source: published-agents epic CI test-fix brief
  // Catches: an omitted manifest value resetting the stored awareness choice on republish.
  it('leaves omitted awareness unset so SQL defaults new agents and preserves existing user settings', async() => {
    // risk: a new package version silently undoing a user's opt-out.
    currentPackageText = JSON.stringify({
      apiVersion: 'sulla/v3', kind: 'Agent', manifestVersion: 1,
      metadata: { slug: 'grok-pr-reviewer', title: 'Grok PR Reviewer', description: 'Reviews PRs.', version: '1.0.0' },
      spec: { provider: 'grok', model: 'grok-4.7', prompt: 'Review the approved pull request head.', tools: [], skills: [], routines: [], config: {}, promptFiles: {} },
    });
    f.failRegistrations = 0;

    await new SullaUseCaseFiles(request).scan();

    expect(f.insertParams).toHaveLength(1);
    expect(f.insertParams[0][23]).toBeNull();
    expect(f.insertSql[0]).toContain('COALESCE($24,TRUE)');
    expect(f.insertSql[0]).toContain('ON CONFLICT DO NOTHING');

    await db.exec("UPDATE agent_definitions SET agent_awareness=FALSE WHERE slug='grok-pr-reviewer'");
    packageRows[0].published_version_id = 'published-v2';
    versions.set('published-v2', currentPackageText);
    await new SullaUseCaseFiles(request).scan();
    expect(f.insertParams).toHaveLength(2);
    expect(f.insertParams[1][23]).toBeNull();
    expect(f.insertSql[1]).toContain('agent_awareness=COALESCE($24,agent_definitions.agent_awareness)');
    expect((await db.query('SELECT agent_awareness,use_case_version_id FROM agent_definitions')).rows)
      .toEqual([{ agent_awareness: false, use_case_version_id: 'published-v2' }]);
  });

  // Story: An owner can keep a linked agent disabled when a newer published package omits enabled.
  // Asked: 2026-12-09 · Source: published-agents epic CI test-fix brief
  // Catches: republishing an omitted enabled field turning an owner-disabled agent back on.
  it('defaults an omitted enabled field on insert and preserves the current disabled value on republish', async() => {
    // risk: a legacy manifest must not silently re-enable an agent.
    f.failRegistrations = 0;
    await new SullaUseCaseFiles(request).scan();
    expect((await db.query('SELECT enabled FROM agent_definitions')).rows).toEqual([{ enabled: true }]);
    await db.exec("UPDATE agent_definitions SET enabled=FALSE WHERE slug='grok-pr-reviewer'");
    packageRows[0].published_version_id = 'published-v2';
    versions.set('published-v2', packageText);
    await new SullaUseCaseFiles(request).scan();
    expect((await db.query('SELECT enabled,use_case_version_id FROM agent_definitions')).rows)
      .toEqual([{ enabled: false, use_case_version_id: 'published-v2' }]);
  });

  it('projects explicit false on insert and explicit true on a later approved version, not a draft', async() => {
    // risk: only the published file version may change whether the agent runs.
    f.failRegistrations = 0;
    const manifest = JSON.parse(packageText);
    manifest.spec.enabled = false;
    currentPackageText = JSON.stringify(manifest);
    const service = new SullaUseCaseFiles(request);
    await service.scan();
    expect((await db.query('SELECT enabled FROM agent_definitions')).rows).toEqual([{ enabled: false }]);

    manifest.spec.enabled = true;
    versions.set('draft-v2', JSON.stringify(manifest));
    await service.scan();
    expect((await db.query('SELECT enabled FROM agent_definitions')).rows).toEqual([{ enabled: false }]);

    packageRows[0].published_version_id = packageRows[0].draft_version_id;
    await service.scan();
    expect((await db.query('SELECT enabled, use_case_version_id FROM agent_definitions')).rows)
      .toEqual([{ enabled: true, use_case_version_id: 'draft-v2' }]);

    manifest.spec.enabled = false;
    versions.set('published-v3', JSON.stringify(manifest));
    packageRows[0].published_version_id = 'published-v3';
    await service.scan();
    expect((await db.query('SELECT enabled, use_case_version_id FROM agent_definitions')).rows)
      .toEqual([{ enabled: false, use_case_version_id: 'published-v3' }]);
  });

  it('projects a published config.yaml package and its sibling markdown into an enabled runtime definition', async() => {
    // risk: canonical Files agents silently fail activation or lose their model, run-location, tool, skill, or prompt configuration.
    const slug = 'budgeter-config-test';
    const config = `name: Budgeter from config\ndescription: Projects team budgets.\ntype: budgeter\nmodelChoice:\n  mode: class\n  class: coding\nrunLocation: vm\nenabled: true\nagentAwareness: false\nmodelSlot: primary\ntools:\n  - budget-review\nskills:\n  - budget-skill\nroutines:\n  - weekly-budget\nwhenToCall: Review a budget before an approval.\nwhenNotToCall: Do not make financial decisions.\nsend: The proposed budget and variance.\nreturns: A reviewed budget.\ncostTier: medium\ncanCall:\n  - codex-sol-worker\nfrontDoor: false\n`;
    const prompt = 'Review the budget documents before suggesting changes.';
    const soul = 'Be precise with totals and assumptions.';
    const goals = 'Flag unexplained budget variance.';
    packageRows.splice(0, packageRows.length);
    for (const [id, name, content] of [
      ['config-file', 'config.yaml', config],
      ['prompt-file', 'prompt.md', prompt],
      ['soul-file', 'soul.md', soul],
      ['goals-file', 'goals.md', goals],
      ['extra-file', 'review-notes.md', 'Extra prompt reference.'],
      ['environment-file', 'environment.md', 'Excluded environment notes.'],
    ]) {
      const versionId = `${ id }-v1`;
      packageRows.push({ id, path: `Use Cases/agents/${ slug }/${ name }`, published_version_id: versionId, current_version_id: versionId });
      versionContents.set(versionKey(id, versionId), content);
    }
    f.failRegistrations = 0;

    await new SullaUseCaseFiles(request).scan();

    const projected = (await db.query(`SELECT slug,name,description,enabled,status,source_kind,system_prompt,soul_content,goals_content,
      allowed_tools,skill_refs,routine_refs,prompt_files,config->>'type' AS type,config->'modelChoice' AS config_model_choice,
      model_choice,run_location,agent_awareness,when_to_call,when_not_to_call,send,returns,cost_tier,can_call,front_door
      FROM agent_definitions WHERE slug=$1`, [slug])).rows[0] as Record<string, unknown>;
    expect(projected).toMatchObject({
      slug,
      name: 'Budgeter from config',
      description: 'Projects team budgets.',
      enabled: true,
      status: 'production',
      source_kind: 'local',
      system_prompt: prompt,
      soul_content: soul,
      goals_content: goals,
      allowed_tools: ['budget-review'],
      skill_refs: ['budget-skill'],
      routine_refs: ['weekly-budget'],
      type: 'budgeter',
      config_model_choice: { mode: 'class', class: 'coding' },
      model_choice: { mode: 'class', class: 'coding' },
      run_location: 'vm',
      agent_awareness: false,
      when_to_call: 'Review a budget before an approval.',
      when_not_to_call: 'Do not make financial decisions.',
      send: 'The proposed budget and variance.',
      returns: 'A reviewed budget.',
      cost_tier: 'medium',
      can_call: ['codex-sol-worker'],
      front_door: false,
    });
    expect(projected.prompt_files).toEqual({
      'prompt.md': prompt,
      'soul.md': soul,
      'goals.md': goals,
      'review-notes.md': 'Extra prompt reference.',
    });
  });

  it('does not activate a config.yaml package that only has a draft version', async() => {
    // risk: unpublished agent drafts becoming runnable before an owner publishes them.
    const slug = 'draft-config-test';
    packageRows.splice(0, packageRows.length, {
      id: 'draft-config-file',
      path: `Use Cases/agents/${ slug }/config.yaml`,
      current_version_id: 'draft-config-v1',
      published_version_id: null,
      draft_version_id: 'draft-config-v1',
    });
    versionContents.set(versionKey('draft-config-file', 'draft-config-v1'), 'name: Draft Agent\n');
    f.failRegistrations = 0;

    await new SullaUseCaseFiles(request).scan();

    expect((await db.query('SELECT slug FROM agent_definitions WHERE slug=$1', [slug])).rows).toEqual([]);
    expect(f.initializedRoutes).toEqual([]);
  });

  it('keeps agent.yaml ahead of config.yaml when both published root manifests exist', async() => {
    // risk: adding the canonical config root silently changing existing agent.yaml package ownership or content.
    const slug = 'manifest-precedence-test';
    packageRows.splice(0, packageRows.length,
      { id: 'legacy-agent-yaml', path: `Use Cases/agents/${ slug }/agent.yaml`, published_version_id: 'agent-yaml-v1', current_version_id: 'agent-yaml-v1' },
      { id: 'canonical-config-yaml', path: `Use Cases/agents/${ slug }/config.yaml`, published_version_id: 'config-yaml-v1', current_version_id: 'config-yaml-v1' });
    versionContents.set(versionKey('legacy-agent-yaml', 'agent-yaml-v1'), `slug: ${ slug }\nname: Agent YAML Winner\nsystemPrompt: Keep the existing manifest precedence.\n`);
    versionContents.set(versionKey('canonical-config-yaml', 'config-yaml-v1'), 'name: Config YAML Loser\n');
    f.failRegistrations = 0;

    await new SullaUseCaseFiles(request).scan();

    expect((await db.query('SELECT name,system_prompt,use_case_file_id FROM agent_definitions WHERE slug=$1', [slug])).rows)
      .toEqual([{ name: 'Agent YAML Winner', system_prompt: 'Keep the existing manifest precedence.', use_case_file_id: 'legacy-agent-yaml' }]);
  });
});

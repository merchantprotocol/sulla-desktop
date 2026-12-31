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
  backgroundLog: {
    warn: vi.fn<(message?: unknown, ...args: unknown[]) => void>(),
    info: vi.fn<(message?: unknown, ...args: unknown[]) => void>(),
    debug: vi.fn<(message?: unknown, ...args: unknown[]) => void>(),
  },
}));

vi.mock('electron', () => ({ Notification: { isSupported: () => false } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: f.backgroundLog } }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: {
  queryOne: vi.fn(async(sql: string, params: any[] = []) => {
    if (sql.includes('initial_export_completed_at')) return { initial_export_completed_at: 'done' };
    if (sql.includes('use_case_files_export_ledger')) return null;
    return (await db.query(sql, params)).rows[0];
  }),
  query: vi.fn(async(sql: string, params: any[] = []) => sql.includes('INSERT INTO use_case_files_export_ledger') ? (await db.query(sql, params)).rows : []),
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
import { UseCaseContentRequest } from '../../Support/UseCaseContentRequest';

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

const ingested: { path: string; body: string }[] = [];
const ingestFailure = { status: 0 };

/** Files ingest: the bytes become the path's new current (draft) version; the published version is unchanged. */
function ingest(endpoint: string, init: RequestInit): Response {
  const path = new URL(endpoint, 'http://files.local').searchParams.get('path') ?? '';
  const body = Buffer.from(init.body as ArrayBuffer).toString('utf8');
  ingested.push({ path, body });
  let row = packageRows.find(candidate => candidate.path === path);
  if (!row) {
    row = { id: `new-${ packageRows.length }`, path, published_version_id: null };
    packageRows.push(row);
  }
  const versionId = `${ row.id }-draft-${ ingested.length }`;
  row.current_version_id = versionId;
  row.draft_version_id = versionId;
  versionContents.set(versionKey(row.id, versionId), body);
  return response({ id: row.id, current_version_id: versionId });
}

function request(endpoint: string, init: RequestInit = {}): Promise<Response> {
  if (endpoint === '/v1/local/system-areas') return Promise.resolve(response([{ id: 'home', systemArea: 'sulla' }]));
  if (endpoint.startsWith('/v1/local/system-areas/ingest?') && init.method === 'PUT') {
    return Promise.resolve(ingestFailure.status ? new Response(null, { status: ingestFailure.status }) : ingest(endpoint, init));
  }
  if (endpoint.startsWith('/v1/files?')) return Promise.resolve(response(packageRows));
  const preview = UseCaseContentRequest.parse(endpoint);
  if (preview) {
    const { fileId, versionId } = preview;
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
      model_choice jsonb, run_location text DEFAULT 'container', run_sandboxed boolean NOT NULL DEFAULT false, user_edited boolean DEFAULT false, updated_at timestamptz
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
    ingested.splice(0, ingested.length);
    ingestFailure.status = 0;
    await db.exec('TRUNCATE use_case_files_export_ledger');
    packageRows.splice(0, packageRows.length, { ...defaultPackageRow });
    f.initializedRoutes = [];
    f.routeCreated = false;
    f.backgroundLog.warn.mockClear();
    f.backgroundLog.info.mockClear();
    f.backgroundLog.debug.mockClear();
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
    const config = `name: Budgeter from config\ndescription: Projects team budgets.\ntype: budgeter\nmodelChoice:\n  mode: class\n  class: coding\nrunLocation: vm\nenabled: true\nagentAwareness: false\nmodelSlot: primary\ntools:\n  - budget-review\nskills:\n  - budget-skill\nroutines:\n  - weekly-budget\nwhenToCall: Review a budget before an approval.\nwhenNotToCall: Do not make financial decisions.\nsend: The proposed budget and variance.\nreturns: A reviewed budget.\ncostTier: medium\nversion: 2.3.0\ncanCall:\n  - codex-sol-worker\nfrontDoor: false\n`;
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
      model_choice,version,run_location,agent_awareness,when_to_call,when_not_to_call,send,returns,cost_tier,can_call,front_door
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
      version: '2.3.0',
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

    // Story: Editing modelChoice or version in an agent's config.yaml takes effect on the running agent
    // Asked: 2026-12-30 · Source: epic PR #4904, config.yaml projection change (#4911)
    // Catches: a republished config.yaml leaving the old model_choice and version in agent_definitions
    const updated = config.replace('  mode: class\n  class: coding\n', '  mode: list\n').replace('version: 2.3.0', 'version: 2.4.0');
    versionContents.set(versionKey('config-file', 'config-file-v2'), updated);
    Object.assign(packageRows.find(row => row.id === 'config-file')!, { published_version_id: 'config-file-v2', current_version_id: 'config-file-v2' });
    await new SullaUseCaseFiles(request).scan();
    expect((await db.query('SELECT model_choice,version FROM agent_definitions WHERE slug=$1', [slug])).rows)
      .toEqual([{ model_choice: { mode: 'list' }, version: '2.4.0' }]);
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
  /** Publish every file at the given ids' current versions as a set of package rows. */
  function seedPackage(slug: string, files: [id: string, name: string, content: string, versionId: string][]): void {
    packageRows.splice(0, packageRows.length);
    for (const [id, name, content, versionId] of files) {
      packageRows.push({ id, path: `Use Cases/agents/${ slug }/${ name }`, published_version_id: versionId, current_version_id: versionId });
      versionContents.set(versionKey(id, versionId), content);
    }
  }

  /** Background log lines the scan wrote: the one-per-scan export summary and any per-agent export warning. */
  function spyScanLogs() {
    f.backgroundLog.info.mockClear();
    f.backgroundLog.warn.mockClear();
    return {
      summaries: () => f.backgroundLog.info.mock.calls.map(call => String(call[0])).filter(line => line.includes('runtime draft export')),
      exportWarnings: () => f.backgroundLog.warn.mock.calls.map(call => call.map(String).join(' ')).filter(line => /export/i.test(line)),
      restore: () => { f.backgroundLog.info.mockClear(); f.backgroundLog.warn.mockClear() },
    };
  }

  const runtimeColumns = `name,description,system_prompt,prompt_content,soul_content,goals_content,allowed_tools,skill_refs,
    routine_refs,config->>'type' AS type,when_to_call,when_not_to_call,send,returns,cost_tier,can_call,run_location,agent_awareness,enabled`;

  // Story: Jonathon's core workers carry newer prompts and delegation cards in the database than their
  // stale config.yaml packages in Files; the scan must keep them running and hand him a reviewable draft,
  // then adopt Files as the source of truth once he publishes that draft.
  it('keeps a newer owner-edited runtime row over a stale config.yaml, exports it as a draft, and adopts it once published', async() => {
    // risk: data loss - the first scan after rebuild silently reverting worker prompts and erasing directory cards.
    const slug = 'runtime-newer-test';
    const configId = '00000000-0000-4000-8000-000000000001';
    const staleVersion = '00000000-0000-4000-8000-0000000000a1';
    f.failRegistrations = 0;
    const { modelRouter } = await import('@pkg/agent/languagemodels/modelRouter');
    vi.spyOn(modelRouter, 'getEditableState').mockResolvedValue({ workerBindings: {} } as any);
    await db.query(`INSERT INTO agent_definitions (id,slug,name,description,system_prompt,prompt_content,soul_content,goals_content,
      allowed_tools,skill_refs,routine_refs,status,enabled,config,prompt_files,source_kind,when_to_call,when_not_to_call,send,returns,
      cost_tier,can_call,agent_awareness,run_location,user_edited,use_case_file_id,use_case_version_id)
      VALUES ('runtime-id',$1,'Runtime Worker','Writes code.','Newer runtime prompt.','Newer runtime prompt.','','',
      ARRAY['exec'],'{}','{}','production',TRUE,'{"type":"worker"}','{}','local','Use for coding.','Not for design.',
      'A full brief.','A PR link.','medium','{}',TRUE,'vm',TRUE,NULL,NULL)`, [slug]);
    const before = (await db.query(`SELECT ${ runtimeColumns } FROM agent_definitions WHERE slug=$1`, [slug])).rows[0];
    seedPackage(slug, [
      [configId, 'config.yaml', 'name: Runtime Worker\ndescription: Writes code.\ntype: worker\ntools:\n  - exec\n', staleVersion],
      ['stale-prompt', 'prompt.md', 'Old Files prompt.', 'stale-prompt-v1'],
      ['stale-soul', 'soul.md', 'Old Files soul.', 'stale-soul-v1'],
    ]);

    // Story: one summary line per scan, none per agent or file; an identical repeat scan logs nothing new.
    // Asked: 2026-12-16 · Source: Product Owner brief, Use Cases sync to Files again
    const logs = spyScanLogs();
    await new SullaUseCaseFiles(request).scan();
    expect(logs.summaries()).toHaveLength(1);
    expect(logs.summaries()[0]).toContain('exported 1, unchanged 0, failed 0');
    expect(logs.exportWarnings()).toEqual([]);

    // The runtime row keeps running unchanged and stays unlinked.
    expect((await db.query(`SELECT ${ runtimeColumns } FROM agent_definitions WHERE slug=$1`, [slug])).rows[0]).toEqual(before);
    expect((await db.query('SELECT use_case_file_id,user_edited FROM agent_definitions WHERE slug=$1', [slug])).rows)
      .toEqual([{ use_case_file_id: null, user_edited: true }]);
    // One draft version per changed file, config.yaml last; published versions are untouched.
    expect(ingested.map(item => item.path)).toEqual([
      `Use Cases/agents/${ slug }/prompt.md`, `Use Cases/agents/${ slug }/soul.md`, `Use Cases/agents/${ slug }/config.yaml`,
    ]);
    expect(ingested[0].body).toBe('Newer runtime prompt.');
    expect(ingested[1].body).toBe('');
    expect(ingested[2].body).toContain('whenToCall: Use for coding.');
    expect(ingested[2].body).toContain('runLocation: vm');
    expect(packageRows.map(row => row.published_version_id)).toEqual([staleVersion, 'stale-prompt-v1', 'stale-soul-v1']);
    expect((await db.query('SELECT package_key,anchor_file_id,anchor_version_id,completed_at IS NOT NULL AS completed FROM use_case_files_export_ledger')).rows)
      .toEqual([{ package_key: `agents/${ slug }`, anchor_file_id: configId, anchor_version_id: staleVersion, completed: true }]);

    // A restart before the owner publishes re-exports nothing.
    const restarted = new SullaUseCaseFiles(request);
    await restarted.scan();
    expect(ingested).toHaveLength(3);
    expect(logs.summaries()).toHaveLength(2);
    expect(logs.summaries()[1]).toContain('exported 0, unchanged 1, failed 0');
    await restarted.scan();
    expect(logs.summaries()).toHaveLength(2);
    expect(ingested).toHaveLength(3);
    logs.restore();

    // The owner publishes the exported drafts; the next scan adopts the package without changing the row.
    for (const row of packageRows) row.published_version_id = row.current_version_id;
    await new SullaUseCaseFiles(request).scan();

    expect(ingested).toHaveLength(3);
    expect((await db.query(`SELECT ${ runtimeColumns } FROM agent_definitions WHERE slug=$1`, [slug])).rows[0]).toEqual(before);
    expect((await db.query('SELECT use_case_file_id,use_case_version_id,user_edited FROM agent_definitions WHERE slug=$1', [slug])).rows)
      .toEqual([{ use_case_file_id: configId, use_case_version_id: packageRows[0].current_version_id, user_edited: false }]);
  });

  // Story: Publishing prompt.md after config.yaml re-projects the agent without overwriting an owner-edited runtime row.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A1 / Defect 1
  // Catches: a prompt-only publication being ignored because the config version did not change.
  it('re-projects a newly published prompt when the config version is unchanged, but preserves owner edits', async() => {
    const slug = 'prompt-republish-test';
    f.failRegistrations = 0;
    seedPackage(slug, [
      ['republish-config', 'config.yaml', 'name: Prompt Republish Agent\n', 'config-v1'],
      ['republish-prompt', 'prompt.md', 'Prompt version one.', 'prompt-v1'],
    ]);
    await new SullaUseCaseFiles(request).scan();
    expect((await db.query('SELECT system_prompt,prompt_content FROM agent_definitions WHERE slug=$1', [slug])).rows[0])
      .toEqual({ system_prompt: 'Prompt version one.', prompt_content: 'Prompt version one.' });

    packageRows[1].published_version_id = 'prompt-v2';
    packageRows[1].current_version_id = 'prompt-v2';
    versionContents.set(versionKey('republish-prompt', 'prompt-v2'), 'Prompt version two.');
    await new SullaUseCaseFiles(request).scan();
    expect((await db.query('SELECT system_prompt,prompt_content,use_case_version_id,user_edited FROM agent_definitions WHERE slug=$1', [slug])).rows[0])
      .toEqual({ system_prompt: 'Prompt version two.', prompt_content: 'Prompt version two.', use_case_version_id: 'config-v1', user_edited: false });

    // Exercise the real Studio/editor entry rather than manufacturing ownership with SQL. The
    // agent-definitions:update IPC handler maps an editor prompt onto both systemPrompt and promptContent.
    const { agentDefinitionService } = await import('../../../services/AgentDefinitionService');
    const linked = await agentDefinitionService.findBySlug(slug);
    expect(linked?.use_case_file_id).toBe('republish-config');
    const edited = await agentDefinitionService.update(linked!.id, { systemPrompt: 'Owner prompt.', promptContent: 'Owner prompt.' }, undefined, { fromEditor: true });
    expect(edited?.user_edited).toBe(true);
    packageRows[1].published_version_id = 'prompt-v3';
    packageRows[1].current_version_id = 'prompt-v3';
    versionContents.set(versionKey('republish-prompt', 'prompt-v3'), 'Prompt version three.');
    await new SullaUseCaseFiles(request).scan();
    expect((await db.query('SELECT system_prompt,prompt_content,user_edited FROM agent_definitions WHERE slug=$1', [slug])).rows[0])
      .toEqual({ system_prompt: 'Owner prompt.', prompt_content: 'Owner prompt.', user_edited: true });
  });

  it('keeps a directory card when a newly published config.yaml omits it', async() => {
    // risk: data loss - delegation directory cards blanked by manifests that never carried them.
    const slug = 'directory-keep-test';
    f.failRegistrations = 0;
    await db.query(`INSERT INTO agent_definitions (id,slug,name,description,system_prompt,prompt_content,status,enabled,config,source_kind,
      when_to_call,when_not_to_call,send,returns,cost_tier,can_call,user_edited,use_case_file_id,use_case_version_id)
      VALUES ('directory-id',$1,'Directory Agent','','Old prompt.','Old prompt.','production',TRUE,'{}','local',
      'Call for audits.','Not for code.','The scope.','Findings.','low','{reviewer}',FALSE,'directory-config','directory-config-v1')`, [slug]);
    seedPackage(slug, [
      ['directory-config', 'config.yaml', 'name: Directory Agent\nwhenNotToCall: ""\n', 'directory-config-v2'],
      ['directory-prompt', 'prompt.md', 'New published prompt.', 'directory-prompt-v2'],
    ]);

    await new SullaUseCaseFiles(request).scan();

    expect((await db.query(`SELECT system_prompt,when_to_call,when_not_to_call,send,returns,cost_tier,can_call,use_case_version_id
      FROM agent_definitions WHERE slug=$1`, [slug])).rows).toEqual([{
      system_prompt: 'New published prompt.', when_to_call: 'Call for audits.', when_not_to_call: '', send: 'The scope.',
      returns: 'Findings.', cost_tier: 'low', can_call: ['reviewer'], use_case_version_id: 'directory-config-v2',
    }]);
    expect(ingested).toEqual([]);
  });

  it('projects and links an unlinked runtime row whose content already matches the published config.yaml', async() => {
    // risk: the migration never completing because identical legacy rows are treated as conflicts.
    const slug = 'identical-content-test';
    f.failRegistrations = 0;
    await db.query(`INSERT INTO agent_definitions (id,slug,name,description,system_prompt,prompt_content,soul_content,goals_content,
      allowed_tools,skill_refs,routine_refs,status,enabled,config,prompt_files,source_kind,when_to_call,when_not_to_call,send,returns,
      cost_tier,can_call,agent_awareness,user_edited,use_case_file_id)
      VALUES ('identical-id',$1,'Same Agent','Same.','Same prompt.','Same prompt.','','',ARRAY['exec'],'{}','{}','production',TRUE,
      '{"type":"helper"}','{}','filesystem-import','','','','',NULL,'{}',TRUE,FALSE,NULL)`, [slug]);
    seedPackage(slug, [
      ['identical-config', 'config.yaml', 'name: Same Agent\ndescription: Same.\ntype: helper\ntools:\n  - exec\nwhenToCall: ""\n', 'identical-config-v1'],
      ['identical-prompt', 'prompt.md', 'Same prompt.', 'identical-prompt-v1'],
    ]);

    await new SullaUseCaseFiles(request).scan();

    expect(ingested).toEqual([]);
    expect((await db.query(`SELECT system_prompt,config,use_case_file_id,use_case_version_id FROM agent_definitions WHERE slug=$1`, [slug])).rows)
      .toEqual([{ system_prompt: 'Same prompt.', config: { type: 'helper' }, use_case_file_id: 'identical-config', use_case_version_id: 'identical-config-v1' }]);
  });
  it('keeps the runtime row and finishes the scan when the draft export fails, then exports on the next scan', async() => {
    // risk: data loss / outage - a Files outage during export failing every scan or overwriting the newer row.
    const slug = 'export-failure-test';
    f.failRegistrations = 0;
    const { modelRouter } = await import('@pkg/agent/languagemodels/modelRouter');
    vi.spyOn(modelRouter, 'getEditableState').mockResolvedValue({ workerBindings: {} } as any);
    await db.query(`INSERT INTO agent_definitions (id,slug,name,description,system_prompt,prompt_content,status,enabled,config,source_kind,
      user_edited,use_case_file_id) VALUES ('export-failure-id',$1,'Failure Worker','','Newer runtime prompt.','Newer runtime prompt.',
      'production',TRUE,'{}','local',FALSE,NULL)`, [slug]);
    seedPackage(slug, [
      ['failure-config', 'config.yaml', 'name: Failure Worker\n', 'failure-config-v1'],
      ['failure-prompt', 'prompt.md', 'Old Files prompt.', 'failure-prompt-v1'],
    ]);
    ingestFailure.status = 503;

    // Story: a failed export is summarised once (with the slug), never as a per-agent warning, and does not fail the scan.
    const logs = spyScanLogs();
    await expect(new SullaUseCaseFiles(request).scan()).resolves.not.toThrow();
    expect(logs.summaries()).toHaveLength(1);
    expect(logs.summaries()[0]).toContain('failed 1');
    expect(logs.summaries()[0]).toContain(slug);
    expect(logs.exportWarnings()).toEqual([]);
    logs.restore();

    expect((await db.query('SELECT system_prompt,use_case_file_id FROM agent_definitions WHERE slug=$1', [slug])).rows)
      .toEqual([{ system_prompt: 'Newer runtime prompt.', use_case_file_id: null }]);
    expect((await db.query('SELECT count(*)::int AS n FROM use_case_files_export_ledger')).rows).toEqual([{ n: 0 }]);

    ingestFailure.status = 0;
    await new SullaUseCaseFiles(request).scan();
    expect(ingested.map(item => item.path)).toEqual([`Use Cases/agents/${ slug }/prompt.md`, `Use Cases/agents/${ slug }/config.yaml`]);
    expect(ingested[0].body).toBe('Newer runtime prompt.');
  });
});

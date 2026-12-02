// SPDX-License-Identifier: GPL-2.0-or-later
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const db = new PGlite();

const f = vi.hoisted(() => ({
  disableBeforeWrite: false,
  failRegistrations: 1,
  insertParams: [] as any[][],
  insertSql: [] as string[],
  initializedRoutes: [] as any[][],
  routeCreated: false,
  afterUnchanged: null as null | (() => void),
}));

vi.mock('electron', () => ({ Notification: { isSupported: () => false } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() } } }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: {
  queryOne: vi.fn(async(sql: string) => sql.includes('initial_export_completed_at')
    ? { initial_export_completed_at: 'done' }
    : (await db.query(sql, ['grok-pr-reviewer'])).rows[0]),
  query: vi.fn(async() => []),
  transaction: vi.fn(async(work: (client: any) => Promise<unknown>) => work({ query: async(sql: string, params: any[] = []) => {
    if (!sql.includes('INSERT INTO agent_definitions')) return { rows: [] };
    f.insertParams.push(params);
    f.insertSql.push(sql);
    if (f.failRegistrations > 0) {
      f.failRegistrations--;
      throw new Error('temporary projection failure');
    }
    if (f.disableBeforeWrite) await db.exec('UPDATE agent_definitions SET enabled=FALSE');
    return db.query(sql, params);
  } })),
} }));
vi.mock('@pkg/agent/database/repositories/PublishedAgentDefinitionProjectionBackupRepository', () => ({
  ProjectionRollbackProtected: class extends Error {},
  PublishedAgentDefinitionProjectionBackupRepository: class {
    async captureBeforeProjection() { return true }
    async markProjected() {}
  },
}));
vi.mock('@pkg/agent/database/repositories/UseCaseRemovalRepository', () => ({
  UseCaseRemovalRepository: class { async listRemoved() { return [] } },
}));
vi.mock('@pkg/agent/services/SkillDefinitionService', () => ({ hashSkillContent: vi.fn(), parseSkillMarkdown: vi.fn() }));
vi.mock('@pkg/agent/memory/MemoryPackLoader', () => ({ installMemoryPackForSkill: vi.fn(), listPacks: async() => [], uninstallPack: vi.fn() }));
vi.mock('@pkg/agent/database/registry/SkillsRegistry', () => ({ skillsRegistry: { invalidate: vi.fn() } }));
vi.mock('@pkg/agent/services/WorkerModelRouting', () => ({ workerModelRouting: {
  reconcilePublishedPackageBinding: vi.fn(async(...args: any[]) => {
    f.initializedRoutes.push(args);
    if (f.routeCreated) { f.afterUnchanged?.(); return { outcome: 'unchanged' } }
    const { postgresClient } = await import('@pkg/agent/database/PostgresClient');
    await postgresClient.transaction(args[4].project);
    f.routeCreated = true;
    return { outcome: 'written', written: { editToken: 'created-token', revision: 1 } };
  }),
} }));

import { SullaUseCaseFiles } from '@pkg/main/sullaUseCaseFiles';

const packageRows = [{ id: 'grok-file', path: 'Use Cases/agents/grok-pr-reviewer/agent.json', published_version_id: 'published-v1', draft_version_id: 'draft-v2' }];
const packageText = JSON.stringify({
  apiVersion: 'sulla/v3', kind: 'Agent', manifestVersion: 1,
  metadata: { slug: 'grok-pr-reviewer', title: 'Grok PR Reviewer', description: 'Reviews PRs.', version: '1.0.0' },
  spec: { agentAwareness: false, provider: 'grok', model: 'grok-4.7', prompt: 'Review the approved pull request head.', tools: [], skills: [], routines: [], config: {}, promptFiles: {} },
});
let currentPackageText = packageText;
const versions = new Map<string, string>();

function response(value: unknown): Response { return new Response(JSON.stringify(value), { status: 200 }); }

function request(endpoint: string): Promise<Response> {
  if (endpoint === '/v1/local/system-areas') return Promise.resolve(response([{ id: 'home', systemArea: 'sulla' }]));
  if (endpoint.startsWith('/v1/files?')) return Promise.resolve(response(packageRows));
  if (endpoint === '/v1/files/grok-file') return Promise.resolve(response(packageRows[0]));
  const preview = '/v1/files/grok-file/preview?versionId=';
  if (endpoint === preview + 'published-v1') return Promise.resolve(new Response(currentPackageText));
  if (endpoint.startsWith(preview) && versions.has(endpoint.slice(preview.length))) {
    return Promise.resolve(new Response(versions.get(endpoint.slice(preview.length))));
  }
  if (endpoint === '/v1/local/system-areas/audit') return Promise.resolve(response({ ok: true }));
  throw new Error(`Unexpected Files request ${ endpoint }`);
}

describe('published legacy agent registration retry', () => {
  beforeAll(async() => {
    await db.exec(`CREATE TABLE agent_definitions (
      id text PRIMARY KEY, slug text UNIQUE, name text, description text, system_prompt text,
      soul_content text, allowed_tools text[], skill_refs text[], routine_refs text[], model_priority jsonb,
      version text, status text, enabled boolean NOT NULL, config jsonb, prompt_content text,
      goals_content text, prompt_files jsonb, provider text, model text, model_slot text, source_kind text,
      when_to_call text, when_not_to_call text, send text, returns text, cost_tier text, can_call text[],
      front_door boolean, use_case_file_id text, use_case_version_id text, agent_awareness boolean,
      model_choice jsonb, updated_at timestamptz
    )`);
  });
  afterAll(async() => { await db.close() });

  beforeEach(async() => {
    await db.exec('TRUNCATE agent_definitions');
    f.disableBeforeWrite = false;
    f.failRegistrations = 1;
    f.insertParams = [];
    f.insertSql = [];
    currentPackageText = packageText;
    versions.clear();
    packageRows[0].published_version_id = 'published-v1';
    f.initializedRoutes = [];
    f.routeCreated = false;
    f.afterUnchanged = null;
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

  it('leaves omitted awareness unset so SQL defaults new agents and preserves existing user settings', async() => {
    // risk: every package rescan runs the upsert, which can silently undo a user's opt-out.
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

    // A fresh scanner observes the stored definition and takes the guarded update branch.
    await new SullaUseCaseFiles(request).scan();
    expect(f.insertParams).toHaveLength(2);
    expect(f.insertParams[1][23]).toBeNull();
    expect(f.insertSql[1]).toContain('agent_awareness=COALESCE($24,agent_definitions.agent_awareness)');
  });

  it('defaults an omitted enabled field on insert and preserves the current disabled value on republish', async() => {
    // risk: a legacy manifest must not silently re-enable an agent.
    f.failRegistrations = 0;
    await new SullaUseCaseFiles(request).scan();
    expect((await db.query('SELECT enabled FROM agent_definitions')).rows).toEqual([{ enabled: true }]);
    f.disableBeforeWrite = true;
    await new SullaUseCaseFiles(request).scan();
    expect((await db.query('SELECT enabled FROM agent_definitions')).rows).toEqual([{ enabled: false }]);
  });

  it('rejects a stale root swap after unchanged model reconciliation before the fallback write', async() => {
    // risk: data accuracy — an unchanged route must not let an older published manifest overwrite a newer root.
    f.failRegistrations = 0;
    await db.query(`INSERT INTO agent_definitions(id,slug,name,source_kind,status,enabled,system_prompt,
      use_case_file_id,use_case_version_id,updated_at)
      VALUES('existing-reviewer','grok-pr-reviewer','Existing reviewer','user','production',TRUE,'Owner prompt',
        'earlier-file','earlier-version',NOW())`);
    f.routeCreated = true;
    f.afterUnchanged = () => { packageRows[0].published_version_id = 'published-v2' };

    const service = new SullaUseCaseFiles(request);
    await expect((service as any).activate('agents', 'grok-pr-reviewer', packageRows))
      .rejects.toThrow('newer file publication');

    expect(f.insertParams).toHaveLength(0);
    expect((await db.query('SELECT system_prompt,use_case_version_id FROM agent_definitions WHERE slug=$1', ['grok-pr-reviewer'])).rows)
      .toEqual([{ system_prompt: 'Owner prompt', use_case_version_id: 'earlier-version' }]);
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
});

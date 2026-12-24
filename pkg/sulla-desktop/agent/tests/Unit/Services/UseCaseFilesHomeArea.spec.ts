// SPDX-License-Identifier: GPL-2.0-or-later
// Producer/consumer contract for the Use Cases home collection. The Files service's real
// HomeSystemFileRepository.systemAreas SQL runs on PGlite and its exact output is what the scanner
// receives from /v1/local/system-areas. The scanner's agent SQL runs on a second PGlite database.
// Faked boundaries: Files HTTP (listing, preview, auditing) and the owner model-mapping store.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { HomeSystemFileRepository } from '../../../../../../services/sulla-files/src/Repositories/HomeSystemFileRepository';

const f = vi.hoisted(() => ({ app: undefined as any, routes: [] as unknown[][] }));

vi.mock('electron', () => ({ Notification: { isSupported: () => false } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() } } }));
vi.mock('@pkg/agent/database/PostgresClient', () => {
  const run = async(text: string, params: any[] = []) => { const r = await f.app.query(text, params); return { rows: r.rows, rowCount: r.affectedRows ?? null } };
  return { postgresClient: {
    query:    async(text: string, params?: any[]) => (await run(text, params)).rows,
    queryOne: async(text: string, params?: any[]) => (await run(text, params)).rows[0] ?? null,
    getClient: async() => ({
      query: async(text: string) => {
        if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
        if (text.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] };
        throw new Error('Unexpected scan-lock query');
      },
      release: () => undefined,
    }),
    transaction: async(work: (client: any) => Promise<unknown>) => {
      await f.app.query('BEGIN');
      try { const result = await work({ query: run }); await f.app.query('COMMIT'); return result } catch (error) { await f.app.query('ROLLBACK'); throw error }
    },
  } };
});
vi.mock('@pkg/agent/memory/MemoryPackLoader', () => ({ installMemoryPackForSkill: vi.fn(), listPacks: vi.fn(async() => []), uninstallPack: vi.fn() }));
vi.mock('@pkg/agent/database/registry/SkillsRegistry', () => ({ skillsRegistry: { invalidate: vi.fn() } }));
vi.mock('@pkg/main/marketplace/databaseArtifacts', () => ({ readDatabaseArtifact: vi.fn(async() => { throw new Error('legacy export must not run') }) }));
vi.mock('@pkg/agent/services/WorkerModelRouting', () => ({ workerModelRouting: {
  assertReusablePublicationMapping: vi.fn(async() => undefined),
  pendingPublicationBindings: vi.fn(async() => []),
  reconcilePublishedPackageBinding: vi.fn(async(...args: any[]) => {
    if (!args[2]) return { outcome: 'unchanged' };
    f.routes.push(args);
    const project = args[4]?.project as ((client: any) => Promise<void>) | undefined;
    if (project) {
      await f.app.query('BEGIN');
      try {
        await project({ query: async(text: string, params: any[] = []) => {
          const result = await f.app.query(text, params);
          return { rows: result.rows, rowCount: result.affectedRows ?? null };
        } });
        await f.app.query('COMMIT');
      } catch (error) {
        await f.app.query('ROLLBACK');
        throw error;
      }
    }
    return { outcome: 'written', written: { editToken: 'token', revision: 1 } };
  }),
  clearPendingPublication: vi.fn(async() => undefined),
  removeBindingForDefinition: vi.fn(async() => undefined),
} }));

import { up as renameBuiltins } from '@pkg/agent/database/migrations/0174_builtin_agent_identities';
import { UseCaseFilesMigrationRepository } from '@pkg/agent/database/repositories/UseCaseFilesMigrationRepository';
import { SullaUseCaseFiles } from '@pkg/main/sullaUseCaseFiles';
import { UseCaseContentRequest } from '../../Support/UseCaseContentRequest';

const OWNER = 'owner-principal';
const HOME = '11111111-1111-4111-8111-111111111111';
const LOGS = '22222222-2222-4222-8222-222222222222';
const FILE = '6c6bc5bd-80ee-492e-b090-1b2f2735dbc0';
const V1 = '99786748-b1a9-4765-bfe7-5bd05e0f146b';
const SLUG = 'qa-chat-grok-20261117';
const ROOT_PATH = `Use Cases/agents/${ SLUG }/agent.yaml`;

// The Files service tables the producer's home query reads.
const FILES_SCHEMA = `
  CREATE TABLE collections (id UUID PRIMARY KEY, owner_user_id TEXT, published BOOLEAN NOT NULL DEFAULT TRUE, legacy_source BOOLEAN NOT NULL DEFAULT FALSE,
    system_area TEXT, is_default BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
  CREATE TABLE file_roots (id TEXT PRIMARY KEY, collection_id UUID);
  CREATE TABLE collection_acl (collection_id UUID, principal_type TEXT, principal_id TEXT, role TEXT);
`;
const APP_SCHEMA = `
  CREATE TABLE use_case_files_state (singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton), initial_export_completed_at TIMESTAMPTZ, last_scan_at TIMESTAMPTZ, last_error TEXT);
  INSERT INTO use_case_files_state(singleton, last_error) VALUES (TRUE, 'Files system areas unavailable (401)');
  CREATE TABLE use_case_files_export_ledger (
    package_key TEXT PRIMARY KEY, artifact_hash TEXT NOT NULL, anchor_file_id UUID, anchor_version_id UUID,
    completed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE skill_definitions (
    slug TEXT PRIMARY KEY, enabled BOOLEAN NOT NULL DEFAULT TRUE, deleted_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    use_case_file_id UUID, use_case_version_id UUID, frontmatter JSONB NOT NULL DEFAULT '{}'::jsonb
  );
  CREATE TABLE workflows (
    id TEXT PRIMARY KEY, enabled BOOLEAN NOT NULL DEFAULT TRUE, status TEXT NOT NULL DEFAULT 'draft', updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    use_case_file_id UUID, use_case_version_id UUID
  );
  CREATE TABLE function_definitions (
    slug TEXT PRIMARY KEY, enabled BOOLEAN NOT NULL DEFAULT TRUE, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), use_case_file_id UUID, use_case_version_id UUID
  );
  CREATE TABLE recipe_definitions (
    slug TEXT PRIMARY KEY, enabled BOOLEAN NOT NULL DEFAULT TRUE, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), use_case_file_id UUID, use_case_version_id UUID
  );
  CREATE TABLE agent_definitions (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', system_prompt TEXT NOT NULL DEFAULT '',
    soul_content TEXT NOT NULL DEFAULT '', allowed_tools TEXT[] NOT NULL DEFAULT '{}', skill_refs TEXT[] NOT NULL DEFAULT '{}', routine_refs TEXT[] NOT NULL DEFAULT '{}',
    model_priority JSONB NOT NULL DEFAULT '[]'::jsonb, version TEXT, status TEXT NOT NULL DEFAULT 'draft', enabled BOOLEAN NOT NULL DEFAULT TRUE,
    config JSONB NOT NULL DEFAULT '{}'::jsonb, prompt_content TEXT NOT NULL DEFAULT '', goals_content TEXT NOT NULL DEFAULT '', prompt_files JSONB NOT NULL DEFAULT '{}'::jsonb,
    provider TEXT, model TEXT, model_slot TEXT, model_choice JSONB, agent_awareness BOOLEAN NOT NULL DEFAULT TRUE, run_location TEXT NOT NULL DEFAULT 'container', run_sandboxed BOOLEAN NOT NULL DEFAULT FALSE, source_kind TEXT NOT NULL DEFAULT 'local', user_edited BOOLEAN NOT NULL DEFAULT FALSE, when_to_call TEXT NOT NULL DEFAULT '', when_not_to_call TEXT NOT NULL DEFAULT '',
    send TEXT NOT NULL DEFAULT '', returns TEXT NOT NULL DEFAULT '', cost_tier TEXT, can_call TEXT[] NOT NULL DEFAULT '{}', front_door BOOLEAN,
    use_case_file_id UUID, use_case_version_id UUID, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;

let filesDb: PGlite;
let calls: string[] = [];
let areas: unknown[] = [];

async function files(endpoint: string, init: RequestInit = {}): Promise<Response> {
  calls.push(`${ init.method ?? 'GET' } ${ endpoint }`);
  if (endpoint === '/v1/local/system-areas') return Response.json(areas);
  if (endpoint.startsWith('/v1/files?')) {
    const query = new URLSearchParams(endpoint.split('?')[1]);
    return Response.json(query.get('collectionId') === HOME ? [{ id: FILE, path: ROOT_PATH, published_version_id: V1 }] : []);
  }
  if (endpoint.startsWith('/v1/files/publish-requests?')) return Response.json({ requests: [] });
  if (UseCaseContentRequest.parse(endpoint)?.fileId === FILE) return new Response(`slug: ${ SLUG }\nname: QA chat Grok\nprovider: grok\nmodel: grok-4.7\nsystemPrompt: Answer MENU_AGENT_OK.\n`);
  if (endpoint === '/v1/local/system-areas/audit') return Response.json({ ok: true });
  return Response.json({ error: `unexpected ${ endpoint }` }, { status: 500 });
}

/** Exactly what GET /v1/local/system-areas returns: the producer's rows, serialized as JSON. */
async function producerResponse(): Promise<unknown[]> {
  return JSON.parse(JSON.stringify(await new HomeSystemFileRepository(filesDb as any).systemAreas(OWNER)));
}

const writes = () => calls.filter(call => !call.startsWith('GET '));
const agents = async() => (await f.app.query('SELECT slug,use_case_file_id FROM agent_definitions')).rows;

beforeAll(async() => { filesDb = new PGlite(); f.app = new PGlite() }, 60_000);
afterAll(async() => { await filesDb?.close(); await f.app?.close() });
beforeEach(async() => {
  await filesDb.exec('DROP TABLE IF EXISTS collections, file_roots, collection_acl;'); await filesDb.exec(FILES_SCHEMA);
  await f.app.exec('DROP TABLE IF EXISTS use_case_files_export_ledger, use_case_files_state, agent_definitions, agent_builtin_seed_ledger, agent_builtin_identity_0174_provenance, sulla_settings, skill_definitions, workflows, function_definitions, recipe_definitions;'); await f.app.exec(APP_SCHEMA);
  calls = []; areas = []; f.routes = [];
});

async function migratedPackage(completed: boolean) {
  await f.app.exec(`
    ALTER TABLE agent_definitions ADD COLUMN is_builtin boolean DEFAULT false, ADD COLUMN builtin_hash text;
    CREATE TABLE agent_builtin_seed_ledger(slug text PRIMARY KEY);
    CREATE TABLE sulla_settings(property text PRIMARY KEY,value text);
    CREATE TABLE IF NOT EXISTS skill_definitions(slug text, enabled boolean, deleted_at timestamptz, updated_at timestamptz, use_case_file_id uuid, use_case_version_id uuid, frontmatter jsonb);
    CREATE TABLE IF NOT EXISTS workflows(id text,enabled boolean,status text,updated_at timestamptz,use_case_file_id uuid);
    CREATE TABLE IF NOT EXISTS function_definitions(slug text,enabled boolean,updated_at timestamptz,use_case_file_id uuid,use_case_version_id uuid);
    CREATE TABLE IF NOT EXISTS recipe_definitions(LIKE function_definitions);
  `);
  if (completed) await f.app.exec('UPDATE use_case_files_state SET initial_export_completed_at=now()');
  await f.app.query(`INSERT INTO agent_definitions(id,slug,name,is_builtin,use_case_file_id,use_case_version_id,status,system_prompt)
    VALUES ('original','opus-worker','Opus Worker',true,$1,$2,'production','original prompt')`, [FILE, V1]);
  await f.app.transaction((tx: import('pg').PoolClient) => renameBuiltins(tx));
}

const JSON_FILE = '00000000-0000-4000-8000-000000000003';
const V2 = '00000000-0000-4000-8000-000000000002';
const folder = 'Use Cases/agents/opus-worker/';
const yamlRoot = { id: FILE, path: folder + 'agent.yaml', published_version_id: V1 };
const jsonRoot = { id: JSON_FILE, path: folder + 'agent.json', published_version_id: V2 };
const winner = JSON.stringify({ apiVersion: 'sulla/v3', kind: 'Agent', metadata: { slug: 'opus-worker', title: 'Opus Worker' }, spec: { prompt: 'JSON prompt' } });
const readRows = async() => (await f.app.query('SELECT id,slug,system_prompt,use_case_file_id,use_case_version_id,status,enabled FROM agent_definitions ORDER BY id')).rows;
const original = { id: 'original', slug: 'advisor', system_prompt: 'original prompt', use_case_file_id: FILE, use_case_version_id: V1, status: 'production', enabled: true };
interface Root { id: string; path: string; published_version_id: string | null; deleted_at?: string }

function publication(rows: Root[] = [yamlRoot, jsonRoot], content = winner) {
  const announce = vi.fn();
  const audits: any[] = [];
  const response = (endpoint: string, init?: RequestInit) => {
    if (endpoint === '/v1/local/system-areas') return Response.json([{ id: HOME, systemArea: 'sulla' }]);
    if (endpoint.startsWith('/v1/files?')) return Response.json(rows);
    if (endpoint.startsWith('/v1/files/publish-requests?')) return Response.json({ requests: [] });
    if (endpoint === '/v1/local/system-areas/audit') { audits.push(JSON.parse(String(init?.body))); return Response.json({ ok: true }) }
    const preview = UseCaseContentRequest.parse(endpoint);
    if (preview && rows.some(r => r.id === preview.fileId)) return new Response(preview.fileId === JSON_FILE ? content : 'slug: opus-worker\nname: Opus Worker\nsystemPrompt: YAML prompt');
    const row = rows.find(r => endpoint.startsWith('/v1/files/' + r.id));
    if (!row) throw new Error(endpoint);
    return Response.json(row);
  };
  const scanner = () => new SullaUseCaseFiles((endpoint, init) => Promise.resolve(response(endpoint, init)), { announce });
  return { scan: () => scanner().scan(), scanner, announce, audits };
}

describe('publication ownership after the identity migration', () => {
  // Story: A desktop owner can use a published Use Case agent during the first migration scan, so the runtime does not stay stale.
  // Asked: 2026-12-08 · Source: published-agents-runtime-sync task brief
  // Catches: a pending scan postponing a published version instead of projecting it into the runtime.
  // risk: data-integrity
  it('projects a new published winner beside the owned root during the first migration scan', async() => {
    await migratedPackage(false);
    expect((await f.app.query('SELECT initial_export_completed_at FROM use_case_files_state')).rows[0].initial_export_completed_at).toBeNull();
    const { scan, announce } = publication();
    for (let pass = 0; pass < 2; pass++) {
      await scan();
      expect(await readRows()).toEqual([{ ...original, system_prompt: 'JSON prompt', use_case_file_id: JSON_FILE, use_case_version_id: V2 }]);
      const state = (await f.app.query('SELECT initial_export_completed_at,last_scan_at,last_error FROM use_case_files_state')).rows[0];
      // The first clean pending scan projects the winner, then intentionally completes the one-time export.
      expect(state.initial_export_completed_at).not.toBeNull();
      expect(state.last_scan_at).not.toBeNull();
      expect(state.last_error).toBeNull();
    }
    expect(announce).not.toHaveBeenCalledWith(expect.objectContaining({ change: 'deleted' }));
  });

  it('projects the new winner onto the original ID after export is completed', async() => {
    await migratedPackage(true);
    const before = (await readRows())[0];
    const { scan, announce } = publication();
    for (let pass = 0; pass < 2; pass++) {
      await scan();
      expect(await readRows()).toEqual([{ ...before, system_prompt: 'JSON prompt', use_case_file_id: JSON_FILE, use_case_version_id: V2 }]);
      expect(announce).not.toHaveBeenCalledWith(expect.objectContaining({ change: 'deleted' }));
    }
  });

  it('audits the invalid winner without archiving the last good row', async() => {
    await migratedPackage(true);
    const before = await readRows();
    const { scan, announce, audits } = publication(undefined, '{');
    await expect(scan()).rejects.toThrow(/retry/);
    expect(await readRows()).toEqual(before);
    expect(audits).toContainEqual(expect.objectContaining({ fileId: JSON_FILE, versionId: V2 }));
    expect(announce).not.toHaveBeenCalled();
  });

  it.each([true, false])('does not resurrect an editor-removed owner (completed: %s)', async(completed) => {
    await migratedPackage(completed);
    await f.app.exec(`UPDATE agent_definitions SET config='{"removedFromEditor":true}',status='archive',enabled=false`);
    const removed = await readRows();
    const { scan, announce } = publication();
    await scan();
    expect(await readRows()).toEqual(removed);
    expect(announce).not.toHaveBeenCalled();
  });

  // Story: A desktop owner keeps an unambiguous agent definition when two published roots claim the same winner.
  // Asked: 2026-12-08 · Source: published-agents-runtime-sync task brief
  // Catches: a split root owner silently overwriting either published definition during projection.
  // risk: data-integrity
  it.each([true, false])('rejects a split owner for a secondary-root match (completed: %s)', async(completed) => {
    await migratedPackage(completed);
    await f.app.query(`INSERT INTO agent_definitions(id,slug,name,use_case_file_id,use_case_version_id,status,enabled)
      VALUES ('second','opus-worker','Other',$1,$2,'archive',false)`, [JSON_FILE, V2]);
    const before = await readRows();
    const { scan, announce } = publication();
    await expect(scan()).rejects.toThrow(/retry/);
    expect(await readRows()).toEqual(before);
    expect(announce).not.toHaveBeenCalled();
  });

  it('projects the sole owner’s updated YAML when the loader skips an unclaimed empty JSON root', async() => {
    await migratedPackage(false);
    const before = (await readRows())[0];
    const updatedYaml = { ...yamlRoot, published_version_id: '00000000-0000-4000-8000-000000000005' };
    const { scan, audits } = publication([updatedYaml, jsonRoot], '');

    await scan();
    expect(await readRows()).toEqual([{ ...before, system_prompt: 'YAML prompt', use_case_file_id: FILE, use_case_version_id: updatedYaml.published_version_id }]);
    expect(audits).toEqual([]);
    // The loader skipped the empty JSON root, but a clean pending scan still completes the one-time export.
    const state = (await f.app.query('SELECT initial_export_completed_at,last_error FROM use_case_files_state')).rows[0];
    expect(state.initial_export_completed_at).not.toBeNull();
    expect(state.last_error).toBeNull();
  });

  it('preserves both published rows when the loader skips the checked root', async() => {
    await migratedPackage(true);
    const yml = { ...yamlRoot, path: folder + 'agent.yml' };
    const yaml = { ...yamlRoot, id: '00000000-0000-4000-8000-000000000004', published_version_id: V2 };
    await f.app.query(`INSERT INTO agent_definitions(id,slug,name,use_case_file_id,use_case_version_id,status,enabled,system_prompt)
      VALUES ('second','opus-worker','Other',$1,$2,'production',true,'second prompt')`, [yaml.id, V2]);
    const before = await readRows();
    const { scanner, announce, audits } = publication([yml, yaml, jsonRoot], '');
    const first = scanner();
    for (const service of [first, first, scanner()]) {
      await expect(service.scan()).rejects.toThrow('Use Case activation will retry for: agents/opus-worker');
      expect(await readRows()).toEqual(before);
      expect(announce).not.toHaveBeenCalled();
      expect(audits.at(-1)).toMatchObject({ action: 'use-case-index-error', fileId: JSON_FILE, versionId: V2 });
    }
  });

  it('preserves both owners when the loader selects canonical YAML and the folder row owns YML', async() => {
    await migratedPackage(true);
    const yaml = { ...yamlRoot, published_version_id: '00000000-0000-4000-8000-000000000005' };
    const yml = { ...yamlRoot, id: '00000000-0000-4000-8000-000000000004', path: folder + 'agent.yml' };
    await f.app.query(`INSERT INTO agent_definitions(id,slug,name,use_case_file_id,use_case_version_id,status,enabled,system_prompt)
      VALUES ('second','opus-worker','Other',$1,$2,'production',true,'second prompt')`, [yml.id, yml.published_version_id]);
    const { scan, announce } = publication([yaml, yml, jsonRoot], '');

    await expect(scan()).rejects.toThrow('Use Case activation will retry for: agents/opus-worker');
    expect(await readRows()).toEqual([original, {
      id: 'second', slug: 'opus-worker', system_prompt: 'second prompt', use_case_file_id: yml.id,
      use_case_version_id: yml.published_version_id, status: 'production', enabled: true,
    }]);
    expect(announce).not.toHaveBeenCalledWith(expect.objectContaining({ change: 'deleted' }));
  });

  // Story: A desktop owner keeps the last indexed agent active while the legacy export is pending and does not claim an unowned root.
  // Asked: 2026-12-08 · Source: published-agents-runtime-sync task brief
  // Catches: a pending scan disabling an existing runtime definition before the one-time export completes.
  // risk: data-integrity
  it.each([
    { label: 'unrelated file', row: { ...yamlRoot, id: HOME, path: 'Documents/notes.md' } },
    { label: 'draft', row: { ...yamlRoot, published_version_id: null } },
    { label: 'deleted root', row: { ...yamlRoot, deleted_at: '2026-01-01' } },
  ])('keeps ordinary folder behavior without an owned live root: $label', async({ row }) => {
    await migratedPackage(false);
    const before = await readRows();
    await publication([row]).scan();
    expect(await readRows()).toEqual(before);
  });

  // Story: A desktop owner does not activate a nested agent manifest that has no published package root.
  // Asked: 2026-12-08 · Source: published-agents-runtime-sync task brief
  // Catches: a nested agent.yaml being treated as the package root and creating an unowned runtime definition.
  // risk: data-integrity
  it('does not claim a published nested manifest without a package root', async() => {
    await migratedPackage(false);
    const before = await readRows();
    const { scan, announce, audits } = publication([{ ...yamlRoot, path: folder + 'nested/agent.yaml' }]);

    await expect(scan()).rejects.toBeInstanceOf(Error);
    expect(await readRows()).toEqual(before);
    expect(announce).not.toHaveBeenCalled();
    expect(f.routes).toEqual([]);
    expect(audits).toEqual([expect.objectContaining({
      action: 'use-case-index-error', fileId: FILE, versionId: V1,
      details: { message: expect.stringContaining('no published agent.json, agent.yaml, agent.yml, or config.yaml root manifest') },
    })]);
  });

  // Story: A desktop owner does not lose the last indexed agent while an initial Files export is still failing.
  // Asked: 2026-12-08 · Source: published-agents-runtime-sync task brief
  // Catches: a failed export being treated as complete and running completed-path disableMissing too early.
  // risk: data-integrity
  it('leaves the original active while a deliberately failing export keeps migration pending', async() => {
    await migratedPackage(false);
    // This DB-only workflow forces a real migration failure through the mocked artifact reader;
    // unlike a clean scan, this pending-path test must not complete the marker.
    await f.app.query(`INSERT INTO workflows(id,enabled,status,updated_at,use_case_file_id)
      VALUES ('legacy-export-failure',TRUE,'production',now(),NULL)`);
    const before = await readRows();
    const { scan, announce } = publication([]);
    await expect(scan()).rejects.toThrow('migration: Use Case initial export will retry for: workflows/legacy-export-failure: legacy export must not run');
    expect(await readRows()).toEqual(before);
    expect(announce).not.toHaveBeenCalledWith({ type: 'agent', slug: 'advisor', change: 'deleted' });
    expect((await f.app.query('SELECT initial_export_completed_at,last_error FROM use_case_files_state')).rows[0]).toEqual({
      initial_export_completed_at: null,
      last_error: expect.stringContaining('workflows/legacy-export-failure: legacy export must not run'),
    });
  });

  // risk: data-integrity — pg parses TIMESTAMPTZ into JS Date (ms precision), truncating microseconds and making exact updated_at=$4 fail forever.
  it('links an exported version across JS Date millisecond truncation while still rejecting a 1ms change', async() => {
    await f.app.query(`INSERT INTO agent_definitions(id,slug,name,system_prompt,status,enabled,updated_at,use_case_file_id,use_case_version_id)
      VALUES ('micro-ts','micro-agent','Micro Agent','prompt','production',TRUE,'2026-12-09T16:25:33.190745Z',NULL,NULL)`);
    const repo = new UseCaseFilesMigrationRepository({
      query:    async(sql: string, params?: unknown[]) => (await f.app.query(sql, params)).rows as any,
      queryOne: async(sql: string, params?: unknown[]) => ((await f.app.query(sql, params)).rows[0] ?? null) as any,
    });
    const candidate = (await repo.listExportCandidates()).find(row => row.slug === 'micro-agent')!;
    expect(candidate.updated_at).toBeInstanceOf(Date);

    // Real 1ms drift must still fail closed.
    await expect(repo.linkExportedVersion('agent', 'micro-agent', new Date((candidate.updated_at as Date).getTime() + 1), FILE, V1))
      .rejects.toThrow('the database row changed while its Files version was being exported');

    // Truncated JS Date matching the same millisecond links cleanly.
    await expect(repo.linkExportedVersion('agent', 'micro-agent', candidate.updated_at, FILE, V1)).resolves.toBeUndefined();
    expect((await f.app.query(`SELECT use_case_file_id,use_case_version_id FROM agent_definitions WHERE slug='micro-agent'`)).rows[0]).toEqual({
      use_case_file_id:    FILE,
      use_case_version_id: V1,
    });
  });
});

describe('Use Cases home collection from the Files system-areas producer', () => {
  it('scans the owner home the producer tags as the sulla area and registers the approved agent there', async() => {
    await filesDb.query(`INSERT INTO collections(id,owner_user_id,system_area,is_default) VALUES ($1,$2,NULL,TRUE),($3,$2,'logs',FALSE)`, [HOME, OWNER, LOGS]);
    await filesDb.query(`INSERT INTO file_roots(id,collection_id) VALUES ('default',$1)`, [HOME]);
    areas = await producerResponse();
    expect(areas).toEqual([{ id: HOME, systemArea: 'sulla' }]);

    await new SullaUseCaseFiles(files).scan();
    expect(calls.some(call => call.startsWith('GET /v1/files?') && call.includes(`collectionId=${ HOME }`))).toBe(true);
    expect(await agents()).toEqual([{ slug: SLUG, use_case_file_id: FILE }]);
    expect(f.routes).toHaveLength(1);
  });

  it('keeps the migrated built-in active across a scan and a legacy-path republish', async() => {
    await migratedPackage(true);
    let version = V1;
    const scanner = new SullaUseCaseFiles(async(endpoint) => {
      const row = { id:FILE, path:'Use Cases/agents/opus-worker/agent.yaml', published_version_id:version };
      if (endpoint === '/v1/local/system-areas') return Response.json([{ id:HOME, systemArea:'sulla' }]);
      if (endpoint.startsWith('/v1/files?')) return Response.json([row]);
      if (UseCaseContentRequest.parse(endpoint)?.fileId === FILE) return new Response(`slug: opus-worker\nname: Opus Worker\nsystemPrompt: ${ version }\n`);
      if (endpoint === `/v1/files/${ FILE }`) return Response.json(row);
      throw new Error(endpoint);
    });
    // Since #4499 an unedited linked row is re-projected whenever its runtime content differs from the
    // published package, even when the anchor version is unchanged, so V1 replaces the stale seeded prompt.
    for (version of [V1, V2]) {
      await scanner.scan();
      expect((await f.app.query('SELECT id,slug,name,enabled,status,system_prompt,use_case_file_id,use_case_version_id FROM agent_definitions')).rows)
        .toEqual([{ id:'original',slug:'advisor',name:'Advisor',enabled:true,status:'production',system_prompt:version,
          use_case_file_id:FILE,use_case_version_id:version }]);
    }
  });

  it.each([
    ['no owner home', async() => producerResponse()],
    ['only another system area', async() => [{ id: LOGS, systemArea: 'logs' }]],
    ['an untagged area', async() => [{ id: HOME, systemArea: null }]],
  ])('reports %s visibly and writes nothing', async(_label, response) => {
    areas = await response();
    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('no owner home area');
    expect(calls).toEqual(['GET /v1/local/system-areas']);
    expect(writes()).toEqual([]);
    expect(await agents()).toEqual([]);
    expect(f.routes).toEqual([]);
    expect((await f.app.query('SELECT initial_export_completed_at,last_error FROM use_case_files_state')).rows[0]).toEqual({ initial_export_completed_at: null, last_error: expect.stringContaining('no owner home area') });
  });
});

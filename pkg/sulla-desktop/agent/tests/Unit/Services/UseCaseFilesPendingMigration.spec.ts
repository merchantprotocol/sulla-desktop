// SPDX-License-Identifier: GPL-2.0-or-later
// Use Cases scan while the one-time migration is pending, on real SQL (PGlite). The agent
// INSERT/ON CONFLICT and repository queries run unchanged. Faked boundaries: Files HTTP API,
// owner model-mapping store, memory packs, database-artifact reader, scheduler adapter, and
// Files-removal reconciliation; the fakes record mutations so safety outcomes are observable.
import { createHash } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';

const f = vi.hoisted(() => ({
  db: undefined as any,
  owned: new Map<string, { agentId: string; editToken: string; pendingPublication?: { fileId: string; versionId: string } }>(),
  routes: [] as any[][],
  removed: [] as any[][],
  memory: [] as string[],
  exportReads: 0,
  removalReads: 0,
  beforeTransaction: undefined as undefined | (() => Promise<void>),
  listingFailure: false,
  partialListing: false,
  scanLockHeld: false,
  fileSequence: 10,
  failNextPublish: false,
  failIngestPath: undefined as string | undefined,
  failPublishPath: undefined as string | undefined,
  blockListing: false,
  listingStarted: undefined as undefined | (() => void),
  releaseListing: undefined as undefined | (() => void),
}));

vi.mock('electron', () => ({ Notification: { isSupported: () => false } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } } }));
import Logging from '@pkg/utils/logging';
vi.mock('@pkg/agent/database/PostgresClient', () => {
  const run = async(text: string, params: any[] = []) => { const r = await f.db.query(text, params); return { rows: r.rows, rowCount: r.affectedRows ?? null } };
  return { postgresClient: {
    query:    async(text: string, params?: any[]) => (await run(text, params)).rows,
    queryOne: async(text: string, params?: any[]) => (await run(text, params)).rows[0] ?? null,
    getClient: async() => {
      let ownsLock = false;
      return {
        query: async(text: string, params?: any[]) => {
          if (text.includes('pg_try_advisory_lock')) {
            ownsLock = !f.scanLockHeld;
            if (ownsLock) f.scanLockHeld = true;
            return { rows: [{ locked: ownsLock }] };
          }
          if (text.includes('pg_advisory_unlock')) {
            if (ownsLock) f.scanLockHeld = false;
            ownsLock = false;
            return { rows: [{ unlocked: true }] };
          }
          return run(text, params);
        },
        release: () => { if (ownsLock) f.scanLockHeld = false; },
      };
    },
    transaction: async(work: (client: any) => Promise<unknown>) => {
      await f.beforeTransaction?.();
      await f.db.query('BEGIN');
      try { const result = await work({ query: run }); await f.db.query('COMMIT'); return result } catch (error) { await f.db.query('ROLLBACK'); throw error }
    },
  } };
});
vi.mock('@pkg/agent/memory/MemoryPackLoader', () => ({
  installMemoryPackForSkill: vi.fn(async() => { f.memory.push('install') }),
  listPacks: vi.fn(async() => { f.memory.push('list'); return [] }),
  uninstallPack: vi.fn(async() => { f.memory.push('uninstall') }),
}));
vi.mock('@pkg/agent/database/registry/SkillsRegistry', () => ({ skillsRegistry: { invalidate: vi.fn(async() => { f.memory.push('skills-invalidate') }) } }));
vi.mock('@pkg/agent/database/repositories/UseCaseRemovalRepository', () => ({ UseCaseRemovalRepository: class { async listRemoved() { f.removalReads++; return [] } } }));
vi.mock('@pkg/main/marketplace/databaseArtifacts', () => ({ readDatabaseArtifact: vi.fn(async(kind: string, slug: string) => {
  f.exportReads++;
  if (kind === 'routine') {
    const row = (await f.db.query('SELECT definition FROM workflows WHERE id=$1', [slug])).rows[0];
    return { kind, manifest: row?.definition ?? { name: slug, nodes: [], edges: [] }, files: { 'support.txt': 'legacy support' } };
  }
  throw new Error(`synthetic unsupported export: ${ kind }/${ slug }`);
}) }));
// Owner mapping store with the real ownership rule: a different agent's mapping is preserved.
vi.mock('@pkg/agent/services/WorkerModelRouting', () => ({ workerModelRouting: {
  reconcilePublishedPackageBinding: vi.fn(async(slug: string, agentId: string, declared: { candidates: unknown[] } | undefined, publication: { fileId: string; versionId: string }, options: { pending?: boolean; settlePending?: { editToken: string; revision: number }; project?: (client: any) => Promise<void> } = {}) => {
    if (!declared) return { outcome: 'unchanged' };
    f.routes.push([slug, agentId, declared.candidates]);
    const owner = f.owned.get(slug);
    if (owner && owner.agentId !== agentId) throw new Error('A different agent already owns this worker mapping; it was preserved.');
    if (owner) return { outcome: 'unchanged' };
    const binding = { editToken: `token-${ agentId }`, revision: 1 };
    if (options.project) {
      // This path projects through WorkerModelRouting rather than PostgresClient.transaction.
      // Preserve the same pre-transaction race/failure injection on both paths.
      await f.beforeTransaction?.();
      await f.db.transaction(options.project);
    }
    f.owned.set(slug, { agentId, editToken: binding.editToken, ...(options.pending ? { pendingPublication: publication } : {}) });
    return { outcome: 'written', written: binding };
  }),
  assertReusablePublicationMapping: vi.fn(async(slug: string, agentId: string, requested: { fileId: string; versionId: string }) => {
    const marker = f.owned.get(slug)?.agentId === agentId ? f.owned.get(slug)?.pendingPublication : undefined;
    if (marker && (marker.fileId !== requested.fileId || marker.versionId !== requested.versionId)) throw new Error('An unsettled package model mapping from another publication exists; it was preserved for the owner to resolve in AI Models.');
  }),
  pendingPublicationBindings: vi.fn(async() => [...f.owned].filter(([, entry]) => entry.pendingPublication)
    .map(([slug, entry]) => ({ slug, agentId: entry.agentId, editToken: entry.editToken, revision: 1, ...entry.pendingPublication! }))),
  clearPendingPublication: vi.fn(async(slug: string, agentId: string, created: { editToken: string }) => {
    const owner = f.owned.get(slug);
    if (owner?.agentId === agentId && owner.editToken === created.editToken) delete owner.pendingPublication;
  }),
  removeBindingForDefinition: vi.fn(async(slug: string, agentId: string, created?: { editToken: string }) => {
    f.removed.push([slug, agentId, created]);
    const owner = f.owned.get(slug);
    if (owner?.agentId === agentId && (!created || owner.editToken === created.editToken)) f.owned.delete(slug);
  }),
} }));

import { RETIRED_CODING_MANAGER_SLUGS } from '@pkg/agent/builtinAgents/index';
import { SullaUseCaseFiles } from '@pkg/main/sullaUseCaseFiles';
import { UseCaseContentRequest } from '../../Support/UseCaseContentRequest';

const SCHEMA = `
  CREATE TABLE use_case_files_state (singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton), initial_export_completed_at TIMESTAMPTZ, last_scan_at TIMESTAMPTZ, last_error TEXT);
  INSERT INTO use_case_files_state(singleton, last_error) VALUES (TRUE, 'Files system areas unavailable (401)');
  CREATE TABLE use_case_files_export_ledger (
    package_key TEXT PRIMARY KEY, artifact_hash TEXT NOT NULL, anchor_file_id UUID, anchor_version_id UUID,
    completed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE agent_definitions (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', system_prompt TEXT NOT NULL DEFAULT '',
    soul_content TEXT NOT NULL DEFAULT '', allowed_tools TEXT[] NOT NULL DEFAULT '{}', skill_refs TEXT[] NOT NULL DEFAULT '{}', routine_refs TEXT[] NOT NULL DEFAULT '{}',
    model_priority JSONB NOT NULL DEFAULT '[]'::jsonb, version TEXT, status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','production','archive')),
    enabled BOOLEAN NOT NULL DEFAULT TRUE, config JSONB NOT NULL DEFAULT '{}'::jsonb, prompt_content TEXT NOT NULL DEFAULT '', goals_content TEXT NOT NULL DEFAULT '',
    prompt_files JSONB NOT NULL DEFAULT '{}'::jsonb, provider TEXT, model TEXT, model_slot TEXT, model_choice JSONB, agent_awareness BOOLEAN NOT NULL DEFAULT TRUE, run_location TEXT NOT NULL DEFAULT 'container', run_sandboxed BOOLEAN NOT NULL DEFAULT FALSE,
    source_kind TEXT NOT NULL DEFAULT 'local' CHECK (source_kind IN ('local','filesystem-import','marketplace')), user_edited BOOLEAN NOT NULL DEFAULT FALSE,
    when_to_call TEXT NOT NULL DEFAULT '', when_not_to_call TEXT NOT NULL DEFAULT '', send TEXT NOT NULL DEFAULT '', returns TEXT NOT NULL DEFAULT '',
    cost_tier TEXT CHECK (cost_tier IS NULL OR cost_tier IN ('low','medium','high')), can_call TEXT[] NOT NULL DEFAULT '{}', front_door BOOLEAN,
    use_case_file_id UUID, use_case_version_id UUID, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE skill_definitions (
    id TEXT, slug TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', tags TEXT[] NOT NULL DEFAULT '{}',
    triggers TEXT[] NOT NULL DEFAULT '{}', body TEXT NOT NULL DEFAULT '', frontmatter JSONB NOT NULL DEFAULT '{}'::jsonb,
    frontmatter_text TEXT NOT NULL DEFAULT '', files JSONB NOT NULL DEFAULT '{}'::jsonb, version TEXT, source_kind TEXT, source_path TEXT,
    source_hash TEXT, enabled BOOLEAN NOT NULL DEFAULT TRUE, deleted_at TIMESTAMPTZ, content_hash TEXT,
    marketplace_template_id TEXT, marketplace_slug TEXT, marketplace_version TEXT, marketplace_author TEXT,
    CONSTRAINT skill_definitions_source_kind_check CHECK (source_kind IN ('builtin','user','marketplace','resources')),
    use_case_file_id UUID, use_case_version_id UUID, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE workflows (
    id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', version TEXT,
    status TEXT NOT NULL DEFAULT 'draft', definition JSONB NOT NULL DEFAULT '{}'::jsonb, enabled BOOLEAN NOT NULL DEFAULT TRUE,
    source_kind TEXT NOT NULL DEFAULT 'user', user_edited BOOLEAN NOT NULL DEFAULT FALSE,
    system BOOLEAN NOT NULL DEFAULT FALSE, content_hash TEXT, location TEXT NOT NULL DEFAULT 'desktop',
    owner_issuer TEXT, owner_subject TEXT,
    use_case_file_id UUID, use_case_version_id UUID, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE function_definitions (slug TEXT PRIMARY KEY, enabled BOOLEAN NOT NULL DEFAULT TRUE, use_case_file_id UUID, use_case_version_id UUID, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
  CREATE TABLE recipe_definitions (slug TEXT PRIMARY KEY, enabled BOOLEAN NOT NULL DEFAULT TRUE, use_case_file_id UUID, use_case_version_id UUID, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
`;

const SLUG = 'qa-chat-grok-20261117';
const FILE = '6c6bc5bd-80ee-492e-b090-1b2f2735dbc0';
const V1 = '99786748-b1a9-4765-bfe7-5bd05e0f146b';
const V2 = '0f6e1a52-6d7b-4c1e-9a43-2f1d8b0c7e11';
const OTHER = 'a1b2c3d4-0000-4000-8000-000000000001';
const OTHER_V = 'a1b2c3d4-0000-4000-8000-000000000002';

type Row = { id: string; path: string; current_version_id: string | null; published_version_id: string | null; deleted_at?: string | null };
let rows: Row[] = [];
let contents = new Map<string, string>();
let calls: { endpoint: string; method: string }[] = [];

const manifest = (slug: string, prompt = 'Answer MENU_AGENT_OK.') => `slug: ${ slug }\nname: QA chat Grok\nprovider: grok\nmodel: grok-4.7\nsystemPrompt: ${ prompt }\n`;
function publish(id: string, path: string, versionId: string | null, body = '') {
  rows = [...rows.filter(row => row.id !== id), { id, path, current_version_id: versionId, published_version_id: versionId }];
  if (versionId) contents.set(`${ id }:${ versionId }`, body);
}

function addDraft(id: string, path: string, versionId: string, body = '') {
  rows = [...rows.filter(row => row.id !== id), { id, path, current_version_id: versionId, published_version_id: null }];
  contents.set(`${ id }:${ versionId }`, body);
}

function addNewerDraft(id: string, path: string, versionId: string, body = '') {
  const current = rows.find(row => row.id === id);
  if (!current) throw new Error(`No Files row to draft: ${ path }`);
  current.current_version_id = versionId;
  contents.set(`${ id }:${ versionId }`, body);
}

function nextUuid(): string {
  const value = String(f.fileSequence++).padStart(12, '0');
  return `00000000-0000-4000-8000-${ value }`;
}

async function files(endpoint: string, init: RequestInit = {}): Promise<Response> {
  calls.push({ endpoint, method: init.method ?? 'GET' });
  if (endpoint === '/v1/local/system-areas') return Response.json([{ id: 'home', systemArea: 'sulla' }]);
  if (endpoint.startsWith('/v1/files?')) {
    if (f.listingFailure) throw new Error('synthetic Files listing failure');
    if (f.partialListing) return Response.json(rows, { headers: { 'X-Next-Cursor': 'same-cursor', 'X-Has-More': 'true' } });
    if (f.blockListing) {
      f.listingStarted?.();
      await new Promise<void>(resolve => { f.releaseListing = resolve; });
    }
    return Response.json(rows);
  }
  if (endpoint.startsWith('/v1/local/system-areas/ingest?')) {
    const url = new URL(endpoint, 'http://files.local');
    const path = url.searchParams.get('path') ?? '';
    const existing = rows.find(row => row.path === path && !row.deleted_at);
    const headers = init.headers as Record<string, string> | undefined;
    const baseVersionId = headers?.['x-sulla-files-base-version'];

    if (existing) {
      if (!baseVersionId || baseVersionId !== existing.current_version_id) {
        return Response.json({ error: 'An existing Files document requires baseVersionId from the version being edited' }, { status: 428 });
      }
      if (f.failIngestPath && path.endsWith(f.failIngestPath)) {
        f.failIngestPath = undefined;
        return Response.json({ error: 'synthetic ingest failure' }, { status: 503 });
      }
      if (f.failNextPublish) {
        f.failNextPublish = false;
        return Response.json({ error: 'synthetic ingest failure' }, { status: 503 });
      }
      const versionId = nextUuid();
      const body = Buffer.from(new Uint8Array(init.body as ArrayBuffer)).toString('utf8');

      existing.current_version_id = versionId;
      // Preserve existing.published_version_id to match real sulla-files semantics.
      contents.set(`${ existing.id }:${ versionId }`, body);
      return Response.json({ id: existing.id, current_version_id: versionId });
    }
    const id = nextUuid();
    const versionId = nextUuid();
    const body = Buffer.from(new Uint8Array(init.body as ArrayBuffer)).toString('utf8');
    rows.push({ id, path, current_version_id: versionId, published_version_id: null });
    contents.set(`${ id }:${ versionId }`, body);
    return Response.json({ id, current_version_id: versionId });
  }
  const publication = /^\/v1\/files\/([^/]+)\/versions\/([^/]+)\/publish$/.exec(endpoint);
  if (publication) {
    const [, fileId, versionId] = publication;
    const file = rows.find(row => row.id === fileId);
    if (f.failPublishPath && file?.path.endsWith(f.failPublishPath)) {
      f.failPublishPath = undefined;
      return new Response(JSON.stringify({ error: 'synthetic Files publish failure' }), { status: 503 });
    }
    if (f.failNextPublish) {
      f.failNextPublish = false;
      return new Response(JSON.stringify({ error: 'synthetic Files publish failure' }), { status: 503 });
    }
    if (!file || file.current_version_id !== versionId) return new Response('', { status: 404 });
    file.published_version_id = versionId;
    return Response.json({ ok: true });
  }
  const preview = UseCaseContentRequest.parse(endpoint);
  if (preview) return new Response(contents.get(`${ preview.fileId }:${ preview.versionId }`) ?? '', { status: 200 });
  if (endpoint === '/v1/local/system-areas/audit') return Response.json({ ok: true });
  return Response.json({ error: `unexpected ${ endpoint }` }, { status: 500 });
}

const sha256Hex = (content: string) => createHash('sha256').update(Buffer.from(content)).digest('hex');
const hashFiles = (entries: Record<string, string>) => {
  const h = createHash('sha256');

  for (const [name, content] of Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))) {
    h.update(name).update('\0').update(Buffer.from(content)).update('\0');
  }
  return h.digest('hex');
};
const resetMarker = (prior: string, target: string, filesMap: Record<string, string>) => {
  const sorted: Record<string, string> = {};

  for (const name of Object.keys(filesMap).sort((a, b) => a.localeCompare(b))) {
    sorted[name] = sha256Hex(filesMap[name]);
  }
  return JSON.stringify({ v: 1, prior, target, files: sorted });
};

const ROOT_PATH = `Use Cases/agents/${ SLUG }/agent.yaml`;
const JSON_ROOT_PATH = `Use Cases/agents/${ SLUG }/agent.json`;
const agent = async(slug = SLUG) => (await f.db.query('SELECT id,slug,enabled,status,model,provider,source_kind,system_prompt,use_case_file_id,use_case_version_id,config FROM agent_definitions WHERE slug=$1', [slug])).rows[0];
const snapshot = async() => {
  const out: Record<string, unknown[]> = {};
  for (const table of ['agent_definitions', 'skill_definitions', 'workflows', 'function_definitions', 'recipe_definitions']) out[table] = (await f.db.query(`SELECT * FROM ${ table } ORDER BY 1`)).rows;
  return out;
};
const writesToFiles = () => calls.filter(call => /\/v1\/local\/system-areas\/(ingest|move)|\/publish(\?|$)/.test(call.endpoint) || (call.method !== 'GET' && !call.endpoint.endsWith('/audit')));

/** Unrelated catalog state that must survive a pending-phase scan byte for byte. */
async function seedCatalog() {
  await f.db.query(`INSERT INTO agent_definitions(id,slug,name,status,enabled,model,provider,config,source_kind) VALUES
    ('agent-disabled','owner-disabled','Disabled','draft',FALSE,'grok-4.5','grok','{"keep":true}','local'),
    ('agent-enabled','owner-enabled','Enabled','production',TRUE,'claude-opus-5-5','anthropic','{}','local'),
    ('agent-builtin','builtin-helper','Builtin','production',TRUE,NULL,NULL,'{}','marketplace'),
    ('agent-linked','linked-agent','Linked','production',TRUE,NULL,'grok','{}','local')`);
  await f.db.query(`UPDATE agent_definitions SET use_case_file_id=$1,use_case_version_id=$2 WHERE slug='linked-agent'`, [OTHER, OTHER_V]);
  await f.db.query(`INSERT INTO skill_definitions(slug,enabled,frontmatter,use_case_file_id,use_case_version_id) VALUES ('memory-skill',TRUE,'{"memory_pack":"true"}',$1,$2)`, [OTHER, OTHER_V]);
  await f.db.query(`INSERT INTO workflows(id,status,enabled,use_case_file_id) VALUES ('draft-flow','draft',FALSE,NULL),('linked-flow','production',TRUE,$1)`, [OTHER]);
  for (const [type, slug] of [
    ['agents', 'owner-disabled'], ['agents', 'owner-enabled'], ['agents', 'builtin-helper'], ['agents', 'linked-agent'],
    ['skills', 'memory-skill'], ['workflows', 'draft-flow'], ['workflows', 'linked-flow'],
  ]) addDraft(nextUuid(), `Use Cases/${ type }/${ slug }/${ type === 'agents' ? 'agent.yaml' : type === 'skills' ? 'SKILL.md' : 'workflow.yaml' }`, nextUuid(), 'draft owned by Files');
}

beforeAll(async() => { f.db = new PGlite() }, 60_000);
afterAll(async() => { await f.db?.close() });
beforeEach(async() => {
  await f.db.exec('DROP TABLE IF EXISTS use_case_files_export_ledger, use_case_files_state, agent_definitions, skill_definitions, workflows, function_definitions, recipe_definitions;');
  await f.db.exec(SCHEMA);
  rows = []; contents = new Map(); calls = [];
  vi.mocked(Logging.background.info).mockClear();
  f.owned.clear(); f.routes = []; f.removed = []; f.memory = []; f.exportReads = 0; f.removalReads = 0; f.beforeTransaction = undefined;
  f.listingFailure = false; f.partialListing = false; f.scanLockHeld = false; f.fileSequence = 10; f.failNextPublish = false;
  f.failIngestPath = undefined; f.failPublishPath = undefined;
  f.blockListing = false; f.listingStarted = undefined; f.releaseListing = undefined;
});

describe('Use Cases scan while the one-time migration is pending', () => {
  // risk: data-integrity — a clean complete listing must close the one-time gate exactly once.
  it('sets the initial-export completion marker after a successful empty scan', async() => {
    await new SullaUseCaseFiles(files).scan();

    const state = (await f.db.query('SELECT initial_export_completed_at,last_scan_at,last_error FROM use_case_files_state')).rows[0];
    expect(state.initial_export_completed_at).not.toBeNull();
    expect(state.last_scan_at).not.toBeNull();
    expect(state.last_error).toBeNull();
  });

  // risk: data-integrity — Files-only drafts stay in place and never become runnable.
  it('leaves a Files-only draft package in place without activating or moving it', async() => {
    const path = 'Use Cases/workflows/files-only-draft/workflow.yaml';
    addDraft(FILE, path, V1, 'nodes: []\nedges: []\n');

    await new SullaUseCaseFiles(files).scan();

    expect(rows).toEqual([{ id: FILE, path, current_version_id: V1, published_version_id: null }]);
    expect((await f.db.query('SELECT * FROM workflows')).rows).toEqual([]);
    expect(calls.some(call => call.endpoint.includes('/move'))).toBe(false);
    expect(writesToFiles()).toEqual([]);
    expect((await f.db.query('SELECT initial_export_completed_at FROM use_case_files_state')).rows[0].initial_export_completed_at).not.toBeNull();
  });

  // risk: availability — a DB-only scheduled workflow with no Files ownership remains armed.
  it('keeps a DB-only armed workflow enabled when its Files package exists only as a draft', async() => {
    const schedule = { archiveWorkflow: vi.fn(async() => {}), refresh: vi.fn(async() => {}) };
    const path = 'Use Cases/workflows/armed-db-only/workflow.yaml';
    await f.db.query(`INSERT INTO workflows(id,name,version,status,definition,enabled)
      VALUES ('armed-db-only','Armed DB-only','4.2.0','production','{"nodes":[],"edges":[]}',TRUE)`);
    addDraft(FILE, path, V1, 'nodes: []\nedges: []\n');
    const service = new SullaUseCaseFiles(files, undefined, undefined, undefined, undefined, schedule);

    await service.scan();
    await service.scan();

    expect((await f.db.query(`SELECT status,enabled,use_case_file_id,use_case_version_id FROM workflows WHERE id='armed-db-only'`)).rows[0])
      .toEqual({ status: 'production', enabled: true, use_case_file_id: null, use_case_version_id: null });
    expect(schedule.archiveWorkflow).not.toHaveBeenCalled();
    expect(schedule.refresh).not.toHaveBeenCalled();
  });

  // risk: data-integrity — an existing Files ownership pointer is never replaced by a new DB export.
  it('preserves and then revokes a linked workflow whose Files package is absent', async() => {
    const schedule = { archiveWorkflow: vi.fn(async() => {}), refresh: vi.fn(async() => {}) };
    await f.db.query(`INSERT INTO workflows(id,name,version,status,definition,enabled,use_case_file_id,use_case_version_id)
      VALUES ('missing-linked-flow','Linked flow','3.1.0','production','{"nodes":[],"edges":[]}',TRUE,$1,$2)`, [OTHER, OTHER_V]);
    const before = (await f.db.query(`SELECT name,version,status,definition,enabled,use_case_file_id,use_case_version_id FROM workflows WHERE id='missing-linked-flow'`)).rows[0];
    const service = new SullaUseCaseFiles(files, undefined, undefined, undefined, undefined, schedule);

    await service.scan();

    const afterPending = (await f.db.query(`SELECT name,version,status,definition,enabled,use_case_file_id,use_case_version_id FROM workflows WHERE id='missing-linked-flow'`)).rows[0];
    expect(afterPending).toEqual(before);
    expect(rows).toEqual([]);
    expect(writesToFiles()).toEqual([]);

    await service.scan();

    expect((await f.db.query(`SELECT status,enabled,use_case_file_id,use_case_version_id FROM workflows WHERE id='missing-linked-flow'`)).rows[0])
      .toEqual({ status: 'archive', enabled: false, use_case_file_id: OTHER, use_case_version_id: OTHER_V });
    expect(schedule.archiveWorkflow).toHaveBeenCalledWith('missing-linked-flow');
    expect(schedule.refresh).toHaveBeenCalledTimes(1);
  });

  // risk: data-integrity — completed-mode revocation never changes a DB-only agent.
  it('preserves a DB-only retired agent row with no Files ownership pointer', async() => {
    const slug = RETIRED_CODING_MANAGER_SLUGS[0];
    await f.db.query(`INSERT INTO agent_definitions(id,slug,name,status,enabled,source_kind)
      VALUES ($1,$2,'DB-only retired agent','production',TRUE,'local')`, [`db-only-${ slug }`, slug]);
    await f.db.query('UPDATE use_case_files_state SET initial_export_completed_at=NOW() WHERE singleton=TRUE');

    await new SullaUseCaseFiles(files).scan();

    expect((await f.db.query('SELECT status,enabled,use_case_file_id FROM agent_definitions WHERE slug=$1', [slug])).rows[0])
      .toEqual({ status: 'production', enabled: true, use_case_file_id: null });
  });

  // risk: data-integrity — only the active published version may reach the runtime.
  it('uses the published agent version when a newer draft exists', async() => {
    publish(FILE, ROOT_PATH, V1, manifest(SLUG, 'Approved published prompt.'));
    addNewerDraft(FILE, ROOT_PATH, V2, manifest(SLUG, 'Unapproved draft prompt.'));

    await new SullaUseCaseFiles(files).scan();

    expect(await agent()).toMatchObject({ system_prompt: 'Approved published prompt.', use_case_file_id: FILE, use_case_version_id: V1 });
    expect(rows[0]).toMatchObject({ current_version_id: V2, published_version_id: V1 });
  });

  // risk: data-integrity — one invalid published workflow must not block a valid sibling or lose its cause.
  it('isolates an invalid YAML package and records its name and parser reason', async() => {
    const schedule = { archiveWorkflow: vi.fn(async() => {}), refresh: vi.fn(async() => {}) };
    publish(FILE, 'Use Cases/workflows/good-routine/workflow.yaml', V1,
      'name: Good routine\nversion: 1.0.0\nnodes: []\nedges: []\n');
    publish(OTHER, 'Use Cases/workflows/bad-routine/workflow.yaml', OTHER_V,
      'name: [broken\napi_key: fixture-only-secret-marker\nversion: 1.0.0\nnodes: []\nedges: []\n');
    const service = new SullaUseCaseFiles(files, undefined, undefined, undefined, undefined, schedule);

    await expect(service.scan()).rejects.toThrow('workflows/bad-routine:');

    expect((await f.db.query(`SELECT status,enabled FROM workflows WHERE id='good-routine'`)).rows[0]).toEqual({ status: 'production', enabled: true });
    expect((await f.db.query(`SELECT id FROM workflows WHERE id='bad-routine'`)).rows).toEqual([]);
    const state = (await f.db.query('SELECT initial_export_completed_at,last_error FROM use_case_files_state')).rows[0];
    expect(state.initial_export_completed_at).toBeNull();
    expect(state.last_error).toContain('workflows/bad-routine:');
    expect(state.last_error).toMatch(/line\s+\d+/i);
    expect(state.last_error).not.toContain('fixture-only-secret-marker');
    expect(schedule.refresh).toHaveBeenCalledTimes(1);
  });

  // risk: data-integrity — a crash after ingest resumes the same package without duplicating versions or changing runtime state.
  it('resumes a partial export after restart and changes only provenance pointers', async() => {
    const definition = {
      name: 'Legacy scheduled flow', description: 'Keep this description', version: '9.4.2',
      nodes: [{ id: 'daily', data: { category: 'trigger', subtype: 'schedule', config: { frequency: 'daily', hour: 7 } } }], edges: [],
    };
    await f.db.query(`INSERT INTO workflows(id,name,description,version,status,definition,enabled,source_kind)
      VALUES ('legacy-scheduled-flow',$1,$2,$3,'production',$4,TRUE,'user')`, [definition.name, definition.description, definition.version, JSON.stringify(definition)]);
    const before = (await f.db.query(`SELECT name,description,version,status,definition,enabled,updated_at FROM workflows WHERE id='legacy-scheduled-flow'`)).rows[0];
    f.failNextPublish = true;

    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('Use Case initial export will retry for: workflows/legacy-scheduled-flow:');
    expect(rows).toHaveLength(1);
    expect(rows[0].path).toBe('Use Cases/workflows/legacy-scheduled-flow/support.txt');
    expect((await f.db.query('SELECT initial_export_completed_at FROM use_case_files_state')).rows[0].initial_export_completed_at).toBeNull();
    expect((await f.db.query(`SELECT completed_at FROM use_case_files_export_ledger WHERE package_key='workflows/legacy-scheduled-flow'`)).rows[0].completed_at).toBeNull();

    await new SullaUseCaseFiles(files).scan();

    const after = (await f.db.query(`SELECT name,description,version,status,definition,enabled,updated_at,use_case_file_id,use_case_version_id FROM workflows WHERE id='legacy-scheduled-flow'`)).rows[0];
    expect(after).toMatchObject({ ...before, use_case_file_id: rows.find(row => row.path.endsWith('/routine.yaml'))?.id, use_case_version_id: rows.find(row => row.path.endsWith('/routine.yaml'))?.published_version_id });
    expect(after.updated_at).toEqual(before.updated_at);
    expect(rows.filter(row => row.path.startsWith('Use Cases/workflows/legacy-scheduled-flow/'))).toHaveLength(2);
    expect(calls.filter(call => call.endpoint.includes('/ingest?') && call.endpoint.includes('support.txt'))).toHaveLength(1);
    expect((await f.db.query('SELECT initial_export_completed_at FROM use_case_files_state')).rows[0].initial_export_completed_at).not.toBeNull();
    const writesBeforeCompletedRescan = writesToFiles().length;

    await new SullaUseCaseFiles(files).scan();

    expect(writesToFiles()).toHaveLength(writesBeforeCompletedRescan);
    expect((await f.db.query(`SELECT status,enabled,version,definition FROM workflows WHERE id='legacy-scheduled-flow'`)).rows[0])
      .toMatchObject({ status: 'production', enabled: true, version: '9.4.2', definition });
  });

  // risk: concurrency — separate scanner instances cannot mutate during another process's scan.
  it('exits without changes when another scanner holds the advisory lock', async() => {
    let started!: () => void;
    const listingStarted = new Promise<void>(resolve => { started = resolve; });
    f.blockListing = true;
    f.listingStarted = started;
    const first = new SullaUseCaseFiles(files).scan();
    await listingStarted;
    const before = await snapshot();
    const callCount = calls.length;

    await new SullaUseCaseFiles(files).scan();

    expect(calls).toHaveLength(callCount);
    expect(await snapshot()).toEqual(before);
    expect((await f.db.query('SELECT initial_export_completed_at,last_scan_at FROM use_case_files_state')).rows[0])
      .toMatchObject({ initial_export_completed_at: null, last_scan_at: null });
    f.blockListing = false;
    f.releaseListing?.();
    await first;
    expect((await f.db.query('SELECT initial_export_completed_at FROM use_case_files_state')).rows[0].initial_export_completed_at).not.toBeNull();
  });

  // risk: availability — an unpublish archives linked workflow rows, stops active runners, and disarms schedules.
  it('disables an unpublished or archived Files-linked workflow and refreshes the scheduler', async() => {
    const schedule = { archiveWorkflow: vi.fn(async() => {}), refresh: vi.fn(async() => {}) };
    const path = 'Use Cases/workflows/linked-workflow/workflow.yaml';
    const archivedPath = 'Use Cases/workflows/archived-workflow/workflow.yaml';
    const workflow = 'name: Linked workflow\nversion: 2.0.0\nnodes: []\nedges: []\n';
    await f.db.query(`INSERT INTO workflows(id,name,version,status,definition,enabled,use_case_file_id,use_case_version_id)
      VALUES ('linked-workflow','Old name','1.0.0','production','{"nodes":[],"edges":[]}',TRUE,$1,$2)`, [FILE, V1]);
    await f.db.query(`INSERT INTO workflows(id,name,version,status,definition,enabled,use_case_file_id,use_case_version_id)
      VALUES ('archived-workflow','Old name','1.0.0','production','{"nodes":[],"edges":[]}',TRUE,$1,$2)`, [OTHER, OTHER_V]);
    publish(FILE, path, V1, workflow);
    publish(OTHER, archivedPath, OTHER_V, workflow.replace('Linked', 'Archived'));
    const service = new SullaUseCaseFiles(files, undefined, undefined, undefined, undefined, schedule);
    await service.scan();
    schedule.archiveWorkflow.mockClear();
    schedule.refresh.mockClear();
    rows[0].published_version_id = null;
    rows[1].deleted_at = '2026-12-08T12:00:00.000Z';

    await service.scan();

    expect((await f.db.query(`SELECT status,enabled,use_case_file_id FROM workflows WHERE id='linked-workflow'`)).rows[0])
      .toEqual({ status: 'archive', enabled: false, use_case_file_id: FILE });
    expect((await f.db.query(`SELECT status,enabled,use_case_file_id FROM workflows WHERE id='archived-workflow'`)).rows[0])
      .toEqual({ status: 'archive', enabled: false, use_case_file_id: OTHER });
    expect(schedule.archiveWorkflow).toHaveBeenCalledTimes(2);
    expect(schedule.archiveWorkflow).toHaveBeenCalledWith('linked-workflow');
    expect(schedule.archiveWorkflow).toHaveBeenCalledWith('archived-workflow');
    expect(schedule.refresh).toHaveBeenCalledTimes(1);
  });

  // risk: availability — a failed manager archival must not leave the local schedule armed or suppress retry.
  it('disables and refreshes locally, then retries runner archival after a manager failure', async() => {
    const schedule = { archiveWorkflow: vi.fn(async() => {}), refresh: vi.fn(async() => {}) };
    const path = 'Use Cases/workflows/retry-archive/workflow.yaml';
    await f.db.query(`INSERT INTO workflows(id,name,version,status,definition,enabled,use_case_file_id,use_case_version_id)
      VALUES ('retry-archive','Retry archive','1.0.0','production','{"nodes":[],"edges":[]}',TRUE,$1,$2)`, [FILE, V1]);
    publish(FILE, path, V1, 'name: Retry archive\nversion: 1.0.0\nnodes: []\nedges: []\n');
    const service = new SullaUseCaseFiles(files, undefined, undefined, undefined, undefined, schedule);
    await service.scan();
    schedule.archiveWorkflow.mockClear();
    schedule.refresh.mockClear();
    rows[0].published_version_id = null;
    schedule.archiveWorkflow.mockRejectedValueOnce(new Error('Workflow manager unavailable; runner archival not confirmed'));

    await expect(service.scan()).rejects.toThrow('runner archival not confirmed');

    expect((await f.db.query(`SELECT status,enabled FROM workflows WHERE id='retry-archive'`)).rows[0])
      .toEqual({ status: 'archive', enabled: false });
    expect(schedule.refresh).toHaveBeenCalledTimes(1);

    await service.scan();

    expect(schedule.archiveWorkflow).toHaveBeenCalledTimes(2);
    expect(schedule.refresh).toHaveBeenCalledTimes(2);
    expect((await f.db.query('SELECT last_error FROM use_case_files_state')).rows[0].last_error).toBeNull();
  });

  // Story: Jonathon can publish a skill version in Files so skill_get/skill_list use the approved version, while a draft-only version stays unavailable.
  // Asked: 2026-12-10 · Source: PUBLISHED-SKILL-NOT-LOADED-BUG.md
  // Catches: a production schema constraint rejecting the published skill, or a draft replacing the currently available row.
  // risk: data-integrity
  it('projects published agent and skill packages over existing rows and ignores an unpublished draft', async() => {
    const skillSlug = 'published-files-skill';
    const skillFile = 'Use Cases/skills/published-files-skill/skill.md';
    const skillVersion = OTHER_V;
    await f.db.query(`INSERT INTO agent_definitions(id,slug,name,description,status,enabled,system_prompt,skill_refs,can_call,source_kind,config)
      VALUES ('agent-existing',$1,'Old agent','Old definition','production',TRUE,'Old prompt',ARRAY['old-skill'],ARRAY['old-worker'],'local','{"owner":"local"}')`, [SLUG]);
    await f.db.query(`INSERT INTO skill_definitions(id,slug,title,description,body,frontmatter,source_kind,source_path,marketplace_template_id,marketplace_slug,marketplace_version,marketplace_author)
      VALUES ('skill-existing',$1,'Old skill','Old description','Old body','{"slug":"${ skillSlug }"}','marketplace','marketplace/old','template-old',$1,'1.0.0','Old publisher')`, [skillSlug]);
    addDraft(OTHER, skillFile, V2, 'A draft stays untouched until published.');
    publish(FILE, JSON_ROOT_PATH, null);
    const service = new SullaUseCaseFiles(files);
    const beforeDraft = await agent();

    await service.scan();

    expect(await agent()).toEqual(beforeDraft);
    expect((await f.db.query(`SELECT title,body,use_case_file_id,use_case_version_id
      FROM skill_definitions WHERE slug=$1`, [skillSlug])).rows[0]).toEqual({
      title: 'Old skill', body: 'Old body', use_case_file_id: null, use_case_version_id: null,
    });

    publish(FILE, JSON_ROOT_PATH, V1, JSON.stringify({
      apiVersion: 'sulla/v3', kind: 'Agent', manifestVersion: 1,
      metadata: { slug: SLUG, title: 'Published agent', description: 'From Files', version: '2.0.0' },
      spec: {
        prompt: 'Published Files prompt.', tools: ['files/read'], skills: [skillSlug], routines: [],
        config: {}, promptFiles: {}, directory: { canCall: ['worker-from-files'] },
      },
    }));
    publish(OTHER, skillFile, skillVersion, '# Published skill\n\nPublished skill body');

    await service.scan();

    expect((await f.db.query(`SELECT id,system_prompt,skill_refs,can_call,use_case_file_id,use_case_version_id
      FROM agent_definitions WHERE slug=$1`, [SLUG])).rows[0]).toEqual({
      id: 'agent-existing', system_prompt: 'Published Files prompt.', skill_refs: [skillSlug], can_call: ['worker-from-files'],
      use_case_file_id: FILE, use_case_version_id: V1,
    });
    expect((await f.db.query(`SELECT slug,title,description,tags,triggers,body,source_kind,source_path,
        marketplace_template_id,marketplace_slug,marketplace_version,marketplace_author,use_case_file_id,use_case_version_id
      FROM skill_definitions WHERE slug=$1`, [skillSlug])).rows[0]).toEqual({
      slug: skillSlug, title: 'Published skill', description: 'Published skill body', tags: [], triggers: [],
      body: '# Published skill\n\nPublished skill body', source_kind: 'user', source_path: null,
      marketplace_template_id: null, marketplace_slug: null, marketplace_version: null, marketplace_author: null,
      use_case_file_id: OTHER, use_case_version_id: skillVersion,
    });
  });

  it('registers a new agent from its published exact root anchor, and nothing else changes', async() => {
    await seedCatalog();
    const before = await snapshot();
    publish(FILE, ROOT_PATH, V1, manifest(SLUG));

    await new SullaUseCaseFiles(files).scan();

    const registered = await agent();
    expect(registered).toMatchObject({ enabled: true, status: 'production', source_kind: 'local', provider: 'grok', model: null, system_prompt: 'Answer MENU_AGENT_OK.', use_case_file_id: FILE, use_case_version_id: V1 });
    expect(f.routes).toEqual([[SLUG, registered.id, [{ provider: 'grok', model: 'grok-4.7' }]]]);
    expect(f.owned.get(SLUG)?.agentId).toBe(registered.id);
    const after = await snapshot();
    expect({ ...after, agent_definitions: after.agent_definitions.filter((row: any) => row.slug !== SLUG) }).toEqual(before);
    // No legacy export, move, ingestion, publication, removal reconciliation or memory work.
    expect(writesToFiles()).toEqual([]);
    expect(f.exportReads).toBe(0);
    expect(f.removalReads).toBe(0);
    expect(f.memory).toEqual([]);
    const state = (await f.db.query('SELECT initial_export_completed_at,last_scan_at,last_error FROM use_case_files_state')).rows[0];
    expect(state.initial_export_completed_at).not.toBeNull();
    expect(state.last_scan_at).not.toBeNull();
    expect(state.last_error).toBeNull();
  });

  it('never re-enables the agent or reinstalls a cleared mapping for the same version, across rescans and restarts', async() => {
    publish(FILE, ROOT_PATH, V1, manifest(SLUG));
    const service = new SullaUseCaseFiles(files);
    await service.scan();
    // The owner disables the agent, clears its model mapping and edits its settings. A Studio settings
    // edit of a linked Files agent marks it user_edited (AgentDefinitionService fromEditor), which is what
    // keeps a rescan from re-projecting the published content over it (#4499).
    await f.db.query(`UPDATE agent_definitions SET enabled=FALSE,status='draft',model=NULL,config='{"owner":"edit"}',user_edited=TRUE WHERE slug=$1`, [SLUG]);
    f.owned.delete(SLUG);
    const edited = await agent();

    await service.scan();
    await new SullaUseCaseFiles(files).scan();
    await new SullaUseCaseFiles(files).scan();

    expect(await agent()).toEqual(edited);
    expect(f.routes).toHaveLength(1);
    expect(f.owned.has(SLUG)).toBe(false);
    // The indexed version is a no-op; a fresh scanner does not restore the owner's cleared mapping.
    expect(f.routes).toHaveLength(1);
  });

  it.each([
    ['a published nested manifest with no root anchor', () => publish(OTHER, `Use Cases/agents/${ SLUG }/nested/agent.yaml`, OTHER_V, manifest(SLUG))],
    ['a published nested manifest beside an unpublished root anchor', () => { publish(FILE, ROOT_PATH, null); publish(OTHER, `Use Cases/agents/${ SLUG }/nested/agent.yaml`, OTHER_V, manifest(SLUG)) }],
  ])('rejects %s without any definition or mapping write', async(_label, arrange) => {
    await seedCatalog();
    const before = await snapshot();
    arrange();
    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow(`Use Case activation will retry for: agents/${ SLUG }:`);
    expect(await snapshot()).toEqual(before);
    expect(f.routes).toEqual([]);
    expect(writesToFiles()).toEqual([]);
    expect(f.memory).toEqual([]);
  });

  it('uses the exact root anchor even when an approved nested duplicate is also published', async() => {
    // Listed before the root file, so a suffix match would pick it.
    publish(OTHER, `Use Cases/agents/${ SLUG }/nested/agent.yaml`, OTHER_V, manifest(SLUG, 'Nested prompt.'));
    publish(FILE, ROOT_PATH, V1, manifest(SLUG, 'Root prompt.'));
    await new SullaUseCaseFiles(files).scan();
    expect(await agent()).toMatchObject({ system_prompt: 'Root prompt.', use_case_file_id: FILE, use_case_version_id: V1 });
  });

  // Story: Jonathon's unedited pre-epic Marketplace agent becomes live through the Files projection.
  // Asked: 2026-12-10 · Source: MARKETPLACE-INSTALL-IS-APPROVAL-BRIEF.md review fix R2
  // Catches: a legacy Marketplace row remaining stranded because it predates Files ownership columns.
  it('adopts an unedited marketplace-owned agent into the same-slug Files package', async() => {
    await f.db.query(`INSERT INTO agent_definitions(id,slug,name,status,enabled,source_kind,user_edited)
      VALUES ('agent-mine',$1,'Legacy Marketplace','production',TRUE,'marketplace',FALSE)`, [SLUG]);
    publish(FILE, ROOT_PATH, V1, manifest(SLUG));

    await new SullaUseCaseFiles(files).scan();

    expect(await agent()).toMatchObject({ id: 'agent-mine', source_kind: 'local', use_case_file_id: FILE, use_case_version_id: V1 });
    expect(f.routes).toHaveLength(1);
  });

  it('does not overwrite a concurrent row during its failed projection, then applies the published version on retry', async() => {
    publish(FILE, ROOT_PATH, V1, manifest(SLUG));
    const service = new SullaUseCaseFiles(files);
    f.beforeTransaction = async() => {
      f.beforeTransaction = undefined;
      await f.db.query(`INSERT INTO agent_definitions(id,slug,name,status,enabled,model,source_kind) VALUES ('agent-racer','${ SLUG }','Racer','draft',FALSE,'grok-4.5','local')`);
    };
    const racer = { id: 'agent-racer', slug: SLUG, enabled: false, status: 'draft', model: 'grok-4.5' };
    // A row that changed mid-activation is a logged skip, not a scan failure (#4499); it must stay untouched.
    await expect(service.scan()).resolves.toBeUndefined();
    expect(await agent()).toMatchObject({ ...racer, use_case_file_id: null });
    expect(f.removed).toEqual([]);
    expect(f.owned.has(SLUG)).toBe(false);

    // A later scan applies the still-published package to the now-existing local row.
    await service.scan();
    const projected = await agent();
    expect(projected).toMatchObject({ id: racer.id, system_prompt: 'Answer MENU_AGENT_OK.', use_case_file_id: FILE, use_case_version_id: V1 });
    expect(f.owned.get(SLUG)?.agentId).toBe(racer.id);
    expect(f.routes).toHaveLength(2);
  });

  it('never overwrites a same-identity registration that won the race and was already edited by its owner', async() => {
    publish(FILE, ROOT_PATH, V1, manifest(SLUG));
    const id = `agent-${ createHash('sha256').update(`sulla-use-case-agent\0${ SLUG }\0${ FILE }`).digest('hex').slice(0, 32) }`;
    f.beforeTransaction = async() => {
      f.beforeTransaction = undefined;
      await f.db.query(`INSERT INTO agent_definitions(id,slug,name,status,enabled,model,source_kind) VALUES ($1,'${ SLUG }','Owner edited','draft',FALSE,NULL,'local')`, [id]);
    };
    await expect(new SullaUseCaseFiles(files).scan()).resolves.toBeUndefined();
    expect(await agent()).toMatchObject({ id, enabled: false, status: 'draft', system_prompt: '', use_case_file_id: null });
  });

  it("keeps another agent's existing mapping and writes no definition", async() => {
    f.owned.set(SLUG, { agentId: 'agent-other-owner', editToken: 'owner-token' });
    publish(FILE, ROOT_PATH, V1, manifest(SLUG));
    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('activation will retry');
    expect(await agent()).toBeUndefined();
    expect(f.owned.get(SLUG)).toEqual({ agentId: 'agent-other-owner', editToken: 'owner-token' });
  });

  it('fails closed before any write when the Files listing is unavailable', async() => {
    await seedCatalog();
    const before = await snapshot();
    publish(FILE, ROOT_PATH, V1, manifest(SLUG));
    f.listingFailure = true;
    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('synthetic Files listing failure');
    expect(await snapshot()).toEqual(before);
    expect(f.routes).toEqual([]);
    expect(writesToFiles()).toEqual([]);
    const lastError = (await f.db.query('SELECT last_error FROM use_case_files_state')).rows[0].last_error;
    expect(lastError).toContain('/v1/files');
    expect(lastError).toContain('synthetic Files listing failure');
  });

  // risk: data-integrity — a repeated paging cursor means the listing is incomplete and must fail before projection.
  it('fails closed before projection when the Files listing repeats its cursor', async() => {
    await seedCatalog();
    const before = await snapshot();
    publish(FILE, ROOT_PATH, V1, manifest(SLUG));
    f.partialListing = true;

    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('repeated cursor');

    expect(await snapshot()).toEqual(before);
    expect(f.routes).toEqual([]);
    expect(writesToFiles()).toEqual([]);
    const lastError = (await f.db.query('SELECT last_error FROM use_case_files_state')).rows[0].last_error;
    expect(lastError).toContain('repeated cursor');
  });

  it('projects a newer publication for the same package in the same running service', async() => {
    publish(FILE, ROOT_PATH, V1, manifest(SLUG, 'First published prompt.'));
    const service = new SullaUseCaseFiles(files);
    await service.scan();
    expect(await agent()).toMatchObject({ system_prompt: 'First published prompt.', use_case_version_id: V1 });

    publish(FILE, ROOT_PATH, V2, manifest(SLUG, 'Newer published prompt.'));
    await service.scan();
    expect(await agent()).toMatchObject({ system_prompt: 'Newer published prompt.', use_case_file_id: FILE, use_case_version_id: V2 });

    // Once registered, the same version is a no-op across additional scans.
    await service.scan();
    await service.scan();
    expect(await agent()).toMatchObject({ system_prompt: 'Newer published prompt.', use_case_file_id: FILE, use_case_version_id: V2 });
    expect(f.owned.get(SLUG)?.agentId).toBe((await agent()).id);
  });

  describe('when the database projection fails', () => {
    it('keeps the definition and model mapping atomic, then retries the published version', async() => {
      publish(FILE, ROOT_PATH, V1, manifest(SLUG));
      const service = new SullaUseCaseFiles(files);
      f.beforeTransaction = async() => {
        f.beforeTransaction = undefined;
        throw new Error('synthetic database failure');
      };

      await expect(service.scan()).rejects.toThrow('Use Case activation will retry');
      expect(await agent()).toBeUndefined();
      expect(f.owned.has(SLUG)).toBe(false);
      expect(f.removed).toEqual([]);

      await service.scan();
      const registered = await agent();
      expect(registered).toMatchObject({ system_prompt: 'Answer MENU_AGENT_OK.', use_case_file_id: FILE, use_case_version_id: V1 });
      expect(f.owned.get(SLUG)?.agentId).toBe(registered.id);
    });
  });

  it('completes the export after a successful pending scan and reconciles on the next scan', async() => {
    publish(FILE, ROOT_PATH, V1, manifest(SLUG));
    const service = new SullaUseCaseFiles(files);
    await service.scan();
    expect(await agent()).toMatchObject({ enabled: true, use_case_file_id: FILE, use_case_version_id: V1 });
    expect(f.removalReads).toBe(0);
    expect((await f.db.query('SELECT initial_export_completed_at,last_scan_at FROM use_case_files_state')).rows[0].initial_export_completed_at).not.toBeNull();

    await service.scan();
    expect(await agent()).toMatchObject({ enabled: true, use_case_file_id: FILE, use_case_version_id: V1 });
    expect(f.removalReads).toBe(1);
    expect(f.memory).toEqual(['list', 'skills-invalidate']);
  });

  it('recovers an unedited partial export whose DB row changed, while failing closed on a user-edited partial export', async() => {
    const oldRoutineYaml = 'name: Old flow\nversion: 1.0.0\nnodes: []\nedges: []\n';
    const newDefinition = { name: 'Updated flow', description: 'Updated', version: '2.0.0', nodes: [], edges: [] };

    await f.db.query(`INSERT INTO workflows(id,name,description,version,status,definition,enabled,source_kind)
      VALUES ('changed-partial','Updated flow','Updated','2.0.0','production',$1,TRUE,'user')`, [JSON.stringify(newDefinition)]);
    publish(FILE, 'Use Cases/workflows/changed-partial/routine.yaml', V1, oldRoutineYaml);
    const oldHash = hashFiles({ 'routine.yaml': oldRoutineYaml });

    await f.db.query(`INSERT INTO use_case_files_export_ledger(package_key,artifact_hash)
      VALUES ('workflows/changed-partial',$1)`, [oldHash]);

    // First attempt fails transiently while publishing the new sibling file: ledger hash stays oldHash because no existing file was rewritten yet.
    const dbDef = (await f.db.query(`SELECT definition FROM workflows WHERE id='changed-partial'`)).rows[0].definition;
    const newHash = hashFiles({ 'routine.yaml': yaml.stringify(dbDef), 'support.txt': 'legacy support' });
    f.failNextPublish = true;
    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('workflows/changed-partial:');
    expect((await f.db.query(`SELECT artifact_hash,completed_at FROM use_case_files_export_ledger WHERE package_key='workflows/changed-partial'`)).rows[0])
      .toEqual({ artifact_hash: oldHash, completed_at: null });

    await new SullaUseCaseFiles(files).scan();

    const completed = (await f.db.query(`SELECT artifact_hash,completed_at,anchor_file_id,anchor_version_id FROM use_case_files_export_ledger WHERE package_key='workflows/changed-partial'`)).rows[0];

    expect(completed.artifact_hash).toBe(newHash);
    expect(completed.completed_at).not.toBeNull();
    expect(completed.anchor_file_id).toBe(FILE);
    const updatedWf = (await f.db.query(`SELECT use_case_file_id,use_case_version_id FROM workflows WHERE id='changed-partial'`)).rows[0];

    expect(updatedWf.use_case_file_id).toBe(FILE);
    expect(updatedWf.use_case_version_id).toBe(completed.anchor_version_id);
    expect((await f.db.query('SELECT initial_export_completed_at FROM use_case_files_state')).rows[0].initial_export_completed_at).not.toBeNull();

    // Now test a user-edited partial export (Files content does NOT match ledger hash): must fail closed.
    await f.db.query(`UPDATE use_case_files_state SET initial_export_completed_at=NULL`);
    const otherDef = { name: 'Edited flow', description: 'Updated', version: '2.0.0', nodes: [], edges: [] };

    await f.db.query(`INSERT INTO workflows(id,name,description,version,status,definition,enabled,source_kind)
      VALUES ('edited-partial','Edited flow','Updated','2.0.0','production',$1,TRUE,'user')`, [JSON.stringify(otherDef)]);
    publish(OTHER, 'Use Cases/workflows/edited-partial/routine.yaml', OTHER_V, 'name: User edited\nversion: 9.9.9\nnodes: []\nedges: []\n');
    await f.db.query(`INSERT INTO use_case_files_export_ledger(package_key,artifact_hash)
      VALUES ('workflows/edited-partial',$1)`, [hashFiles({ 'routine.yaml': oldRoutineYaml })]);

    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('workflows/edited-partial:');
  });

  it('anchors an ineligible archived workflow partial export when Files is unedited and never resurrects it', async() => {
    const yamlBody = 'name: Dreamer\nversion: 1.0.0\nnodes: []\nedges: []\n';

    await f.db.query(`INSERT INTO workflows(id,name,version,status,definition,enabled,source_kind)
      VALUES ('core-routine-dreamer','Dreamer','1.0.0','archive','{"nodes":[],"edges":[]}',FALSE,'user')`);
    publish(FILE, 'Use Cases/workflows/core-routine-dreamer/routine.yaml', V1, yamlBody);
    await f.db.query(`INSERT INTO use_case_files_export_ledger(package_key,artifact_hash)
      VALUES ('workflows/core-routine-dreamer',$1)`, [hashFiles({ 'routine.yaml': yamlBody })]);

    await new SullaUseCaseFiles(files).scan();

    const ledgerRow = (await f.db.query(`SELECT completed_at,anchor_file_id,anchor_version_id FROM use_case_files_export_ledger WHERE package_key='workflows/core-routine-dreamer'`)).rows[0];

    expect(ledgerRow.completed_at).not.toBeNull();
    expect(ledgerRow.anchor_file_id).toBe(FILE);
    expect(ledgerRow.anchor_version_id).toBe(V1);

    // Subsequent scan sees completed ledger anchor and does NOT resurrect the archived workflow.
    await new SullaUseCaseFiles(files).scan();
    const wf = (await f.db.query(`SELECT status,enabled FROM workflows WHERE id='core-routine-dreamer'`)).rows[0];

    expect(wf).toEqual({ status: 'archive', enabled: false });
  });

  it('fails closed on an ineligible partial export whose Files copy was edited by a user', async() => {
    await f.db.query(`INSERT INTO workflows(id,name,version,status,definition,enabled,source_kind)
      VALUES ('archived-edited','Archived Edited','1.0.0','archive','{"nodes":[],"edges":[]}',FALSE,'user')`);
    publish(FILE, 'Use Cases/workflows/archived-edited/routine.yaml', V1, 'name: Human edited\nversion: 2.0.0\nnodes: []\nedges: []\n');
    await f.db.query(`INSERT INTO use_case_files_export_ledger(package_key,artifact_hash)
      VALUES ('workflows/archived-edited',$1)`, [hashFiles({ 'routine.yaml': 'name: Original export\nversion: 1.0.0\nnodes: []\nedges: []\n' })]);

    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('workflows/archived-edited: the database row for its partial export is no longer eligible');
  });

  // risk: data-integrity — an interrupted publish after ingest during a reset must finish publishing on retry without mistaking our own draft for a user edit.
  it('resumes a publish-after-ingest failure during an authorized partial-export reset', async() => {
    const oldRoutineYaml = 'name: Old flow\nversion: 1.0.0\nnodes: []\nedges: []\n';
    const newDefinition = { name: 'Updated flow', description: 'Updated', version: '2.0.0', nodes: [], edges: [] };
    const oldHash = hashFiles({ 'routine.yaml': oldRoutineYaml });

    await f.db.query(`INSERT INTO workflows(id,name,description,version,status,definition,enabled,source_kind)
      VALUES ('publish-after-ingest','Updated flow','Updated','2.0.0','production',$1,TRUE,'user')`, [JSON.stringify(newDefinition)]);
    const dbDef = (await f.db.query(`SELECT definition FROM workflows WHERE id='publish-after-ingest'`)).rows[0].definition;
    const newHash = hashFiles({ 'routine.yaml': yaml.stringify(dbDef), 'support.txt': 'legacy support' });
    publish(FILE, 'Use Cases/workflows/publish-after-ingest/routine.yaml', V1, oldRoutineYaml);
    await f.db.query(`INSERT INTO use_case_files_export_ledger(package_key,artifact_hash)
      VALUES ('workflows/publish-after-ingest',$1)`, [oldHash]);

    f.failPublishPath = 'workflows/publish-after-ingest/routine.yaml';
    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('workflows/publish-after-ingest:');
    const routineRow = rows.find(row => row.path.endsWith('/routine.yaml'))!;
    const expectedMarker = resetMarker(oldHash, newHash, { 'routine.yaml': oldRoutineYaml });

    expect(routineRow.published_version_id).toBe(V1);
    expect(routineRow.current_version_id).not.toBe(V1);
    expect((await f.db.query(`SELECT artifact_hash,completed_at FROM use_case_files_export_ledger WHERE package_key='workflows/publish-after-ingest'`)).rows[0])
      .toEqual({ artifact_hash: expectedMarker, completed_at: null });

    await new SullaUseCaseFiles(files).scan();

    expect(routineRow.published_version_id).toBe(routineRow.current_version_id);
    const completed = (await f.db.query(`SELECT artifact_hash,completed_at,anchor_file_id,anchor_version_id FROM use_case_files_export_ledger WHERE package_key='workflows/publish-after-ingest'`)).rows[0];

    expect(completed).toMatchObject({ artifact_hash: newHash, anchor_file_id: FILE, anchor_version_id: routineRow.current_version_id });
    expect(completed.completed_at).not.toBeNull();
  });

  // risk: data-integrity — a pre-existing draft over a published version must fail closed even if its bytes happen to match desired.
  it.each([
    ['different bytes', 'name: User draft\nversion: 9.9.9\nnodes: []\nedges: []\n'],
    ['bytes matching desired', null],
  ])('fails closed on a pre-existing user draft with %s before a reset begins', async(_label, draftBody) => {
    const oldRoutineYaml = 'name: Old flow\nversion: 1.0.0\nnodes: []\nedges: []\n';
    const newDefinition = { name: 'Updated flow', description: 'Updated', version: '2.0.0', nodes: [], edges: [] };
    const oldHash = hashFiles({ 'routine.yaml': oldRoutineYaml });

    await f.db.query(`INSERT INTO workflows(id,name,description,version,status,definition,enabled,source_kind)
      VALUES ('preexisting-draft','Updated flow','Updated','2.0.0','production',$1,TRUE,'user')`, [JSON.stringify(newDefinition)]);
    const dbDef = (await f.db.query(`SELECT definition FROM workflows WHERE id='preexisting-draft'`)).rows[0].definition;
    publish(FILE, 'Use Cases/workflows/preexisting-draft/routine.yaml', V1, oldRoutineYaml);
    addNewerDraft(FILE, 'Use Cases/workflows/preexisting-draft/routine.yaml', V2, draftBody ?? yaml.stringify(dbDef));
    await f.db.query(`INSERT INTO use_case_files_export_ledger(package_key,artifact_hash)
      VALUES ('workflows/preexisting-draft',$1)`, [oldHash]);

    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('workflows/preexisting-draft:');
    expect(rows.find(row => row.path.endsWith('/routine.yaml'))).toMatchObject({ current_version_id: V2, published_version_id: V1 });
    expect((await f.db.query(`SELECT artifact_hash,completed_at FROM use_case_files_export_ledger WHERE package_key='workflows/preexisting-draft'`)).rows[0])
      .toEqual({ artifact_hash: oldHash, completed_at: null });
  });

  // risk: data-integrity — a multi-file partial export reset interrupted after file #1 must resume cleanly on retry.
  it('resumes a multi-file partial-export reset interrupted after the first existing file is rewritten', async() => {
    const oldRoutineYaml = 'name: Old multi\nversion: 1.0.0\nnodes: []\nedges: []\n';
    const oldSupport = 'old support';
    const newDefinition = { name: 'New multi', description: 'Updated', version: '2.0.0', nodes: [], edges: [] };
    const oldHash = hashFiles({ 'routine.yaml': oldRoutineYaml, 'support.txt': oldSupport });

    await f.db.query(`INSERT INTO workflows(id,name,description,version,status,definition,enabled,source_kind)
      VALUES ('multi-reset','New multi','Updated','2.0.0','production',$1,TRUE,'user')`, [JSON.stringify(newDefinition)]);
    const dbDef = (await f.db.query(`SELECT definition FROM workflows WHERE id='multi-reset'`)).rows[0].definition;
    const newYaml = yaml.stringify(dbDef);
    const newHash = hashFiles({ 'routine.yaml': newYaml, 'support.txt': 'legacy support' });
    publish(FILE, 'Use Cases/workflows/multi-reset/routine.yaml', V1, oldRoutineYaml);
    publish(OTHER, 'Use Cases/workflows/multi-reset/support.txt', OTHER_V, oldSupport);
    await f.db.query(`INSERT INTO use_case_files_export_ledger(package_key,artifact_hash)
      VALUES ('workflows/multi-reset',$1)`, [oldHash]);

    f.failIngestPath = 'workflows/multi-reset/routine.yaml';
    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('workflows/multi-reset:');
    const supportAfterFail = rows.find(row => row.path.endsWith('/support.txt'))!;
    const routineAfterFail = rows.find(row => row.path.endsWith('/routine.yaml'))!;
    const expectedMarker = resetMarker(oldHash, newHash, { 'routine.yaml': oldRoutineYaml, 'support.txt': oldSupport });

    expect(contents.get(`${ supportAfterFail.id }:${ supportAfterFail.current_version_id }`)).toBe('legacy support');
    expect(contents.get(`${ routineAfterFail.id }:${ routineAfterFail.current_version_id }`)).toBe(oldRoutineYaml);
    expect((await f.db.query(`SELECT artifact_hash,completed_at FROM use_case_files_export_ledger WHERE package_key='workflows/multi-reset'`)).rows[0])
      .toEqual({ artifact_hash: expectedMarker, completed_at: null });

    await new SullaUseCaseFiles(files).scan();

    const completed = (await f.db.query(`SELECT artifact_hash,completed_at,anchor_file_id,anchor_version_id FROM use_case_files_export_ledger WHERE package_key='workflows/multi-reset'`)).rows[0];

    expect(completed.artifact_hash).toBe(newHash);
    expect(completed.completed_at).not.toBeNull();
    expect(completed.anchor_file_id).toBe(FILE);
    expect(supportAfterFail.published_version_id).toBe(supportAfterFail.current_version_id);
    expect(routineAfterFail.published_version_id).toBe(routineAfterFail.current_version_id);
    expect(contents.get(`${ routineAfterFail.id }:${ routineAfterFail.current_version_id }`)).toBe(newYaml);
  });

  // risk: data-integrity — a published user edit on an un-rewritten sibling mid-reset must fail closed and preserve that edit.
  it('fails closed when a user edits and publishes an un-rewritten sibling file mid-reset', async() => {
    const oldRoutineYaml = 'name: Old multi\nversion: 1.0.0\nnodes: []\nedges: []\n';
    const oldSupport = 'old support';
    const userEditedYaml = 'name: User published edit\nversion: 9.9.9\nnodes: []\nedges: []\n';
    const newDefinition = { name: 'New multi', description: 'Updated', version: '2.0.0', nodes: [], edges: [] };
    const oldHash = hashFiles({ 'routine.yaml': oldRoutineYaml, 'support.txt': oldSupport });

    await f.db.query(`INSERT INTO workflows(id,name,description,version,status,definition,enabled,source_kind)
      VALUES ('multi-reset-user-edit','New multi','Updated','2.0.0','production',$1,TRUE,'user')`, [JSON.stringify(newDefinition)]);
    const dbDef = (await f.db.query(`SELECT definition FROM workflows WHERE id='multi-reset-user-edit'`)).rows[0].definition;
    const newHash = hashFiles({ 'routine.yaml': yaml.stringify(dbDef), 'support.txt': 'legacy support' });
    publish(FILE, 'Use Cases/workflows/multi-reset-user-edit/routine.yaml', V1, oldRoutineYaml);
    publish(OTHER, 'Use Cases/workflows/multi-reset-user-edit/support.txt', OTHER_V, oldSupport);
    await f.db.query(`INSERT INTO use_case_files_export_ledger(package_key,artifact_hash)
      VALUES ('workflows/multi-reset-user-edit',$1)`, [oldHash]);

    f.failIngestPath = 'workflows/multi-reset-user-edit/routine.yaml';
    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('workflows/multi-reset-user-edit:');
    const expectedMarker = resetMarker(oldHash, newHash, { 'routine.yaml': oldRoutineYaml, 'support.txt': oldSupport });

    // User edits and publishes routine.yaml before the retry scan runs.
    publish(FILE, 'Use Cases/workflows/multi-reset-user-edit/routine.yaml', V2, userEditedYaml);

    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('the database package changed after its partial Files export began');
    const routineRow = rows.find(row => row.path.endsWith('/routine.yaml'))!;

    expect(routineRow).toMatchObject({ current_version_id: V2, published_version_id: V2 });
    expect(contents.get(`${ routineRow.id }:${ routineRow.current_version_id }`)).toBe(userEditedYaml);
    expect((await f.db.query(`SELECT artifact_hash,completed_at FROM use_case_files_export_ledger WHERE package_key='workflows/multi-reset-user-edit'`)).rows[0])
      .toEqual({ artifact_hash: expectedMarker, completed_at: null });
  });

  // risk: data-integrity — a user draft with different bytes on an un-rewritten sibling mid-reset must fail closed and preserve that draft.
  it('fails closed when a user creates a differing draft on an un-rewritten sibling file mid-reset', async() => {
    const oldRoutineYaml = 'name: Old multi\nversion: 1.0.0\nnodes: []\nedges: []\n';
    const oldSupport = 'old support';
    const userDraftYaml = 'name: User draft mid-reset\nversion: 8.8.8\nnodes: []\nedges: []\n';
    const newDefinition = { name: 'New multi', description: 'Updated', version: '2.0.0', nodes: [], edges: [] };
    const oldHash = hashFiles({ 'routine.yaml': oldRoutineYaml, 'support.txt': oldSupport });

    await f.db.query(`INSERT INTO workflows(id,name,description,version,status,definition,enabled,source_kind)
      VALUES ('multi-reset-user-draft','New multi','Updated','2.0.0','production',$1,TRUE,'user')`, [JSON.stringify(newDefinition)]);
    const dbDef = (await f.db.query(`SELECT definition FROM workflows WHERE id='multi-reset-user-draft'`)).rows[0].definition;
    const newHash = hashFiles({ 'routine.yaml': yaml.stringify(dbDef), 'support.txt': 'legacy support' });
    publish(FILE, 'Use Cases/workflows/multi-reset-user-draft/routine.yaml', V1, oldRoutineYaml);
    publish(OTHER, 'Use Cases/workflows/multi-reset-user-draft/support.txt', OTHER_V, oldSupport);
    await f.db.query(`INSERT INTO use_case_files_export_ledger(package_key,artifact_hash)
      VALUES ('workflows/multi-reset-user-draft',$1)`, [oldHash]);

    f.failIngestPath = 'workflows/multi-reset-user-draft/routine.yaml';
    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('workflows/multi-reset-user-draft:');
    const expectedMarker = resetMarker(oldHash, newHash, { 'routine.yaml': oldRoutineYaml, 'support.txt': oldSupport });

    addNewerDraft(FILE, 'Use Cases/workflows/multi-reset-user-draft/routine.yaml', V2, userDraftYaml);

    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('the database package changed after its partial Files export began');
    const routineRow = rows.find(row => row.path.endsWith('/routine.yaml'))!;

    expect(routineRow).toMatchObject({ current_version_id: V2, published_version_id: V1 });
    expect(contents.get(`${ routineRow.id }:${ routineRow.current_version_id }`)).toBe(userDraftYaml);
    expect((await f.db.query(`SELECT artifact_hash,completed_at FROM use_case_files_export_ledger WHERE package_key='workflows/multi-reset-user-draft'`)).rows[0])
      .toEqual({ artifact_hash: expectedMarker, completed_at: null });
  });

  // risk: data-integrity — if the DB changes again to a third version mid-reset, the scanner must fail closed instead of overwriting.
  it('fails closed when the database changes to a third hash after a multi-file reset started', async() => {
    const oldRoutineYaml = 'name: Old multi\nversion: 1.0.0\nnodes: []\nedges: []\n';
    const oldSupport = 'old support';
    const secondDefinition = { name: 'Second multi', description: 'Second', version: '2.0.0', nodes: [], edges: [] };
    const thirdDefinition = { name: 'Third multi', description: 'Third', version: '3.0.0', nodes: [], edges: [] };
    const oldHash = hashFiles({ 'routine.yaml': oldRoutineYaml, 'support.txt': oldSupport });

    await f.db.query(`INSERT INTO workflows(id,name,description,version,status,definition,enabled,source_kind)
      VALUES ('multi-reset-drift','Second multi','Second','2.0.0','production',$1,TRUE,'user')`, [JSON.stringify(secondDefinition)]);
    const dbDef = (await f.db.query(`SELECT definition FROM workflows WHERE id='multi-reset-drift'`)).rows[0].definition;
    const secondHash = hashFiles({ 'routine.yaml': yaml.stringify(dbDef), 'support.txt': 'legacy support' });
    publish(FILE, 'Use Cases/workflows/multi-reset-drift/routine.yaml', V1, oldRoutineYaml);
    publish(OTHER, 'Use Cases/workflows/multi-reset-drift/support.txt', OTHER_V, oldSupport);
    await f.db.query(`INSERT INTO use_case_files_export_ledger(package_key,artifact_hash)
      VALUES ('workflows/multi-reset-drift',$1)`, [oldHash]);

    f.failIngestPath = 'workflows/multi-reset-drift/routine.yaml';
    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('workflows/multi-reset-drift:');
    const expectedMarker = resetMarker(oldHash, secondHash, { 'routine.yaml': oldRoutineYaml, 'support.txt': oldSupport });

    expect((await f.db.query(`SELECT artifact_hash,completed_at FROM use_case_files_export_ledger WHERE package_key='workflows/multi-reset-drift'`)).rows[0])
      .toEqual({ artifact_hash: expectedMarker, completed_at: null });

    await f.db.query(`UPDATE workflows SET name='Third multi',version='3.0.0',definition=$1 WHERE id='multi-reset-drift'`, [JSON.stringify(thirdDefinition)]);

    await expect(new SullaUseCaseFiles(files).scan()).rejects.toThrow('the database package changed after its partial Files export began');
    const routineRow = rows.find(row => row.path.endsWith('/routine.yaml'))!;

    expect(contents.get(`${ routineRow.id }:${ routineRow.current_version_id }`)).toBe(oldRoutineYaml);
    expect((await f.db.query(`SELECT artifact_hash,completed_at FROM use_case_files_export_ledger WHERE package_key='workflows/multi-reset-drift'`)).rows[0])
      .toEqual({ artifact_hash: expectedMarker, completed_at: null });
  });

  // Story: Jonathon's paused Files-published workflow stays paused across rescans of the same published version and populates desktop owner metadata
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #4352 MF-7
  // Catches: SullaUseCaseFiles re-upserting an already-indexed routine version and silently re-enabling a paused workflow
  it('preserves a paused workflow across rescans of the same published version and populates owner metadata', async() => {
    const schedule = { archiveWorkflow: vi.fn(async() => {}), refresh: vi.fn(async() => {}) };
    const routineSlug = 'paused-routine';
    publish(FILE, `Use Cases/workflows/${ routineSlug }/workflow.yaml`, V1,
      'name: Paused routine\nversion: 1.0.0\nnodes: []\nedges: []\n');
    const service = new SullaUseCaseFiles(files, undefined, undefined, undefined, undefined, schedule);

    await service.scan();

    expect((await f.db.query(
      'SELECT status,enabled,owner_issuer,owner_subject,use_case_file_id,use_case_version_id FROM workflows WHERE id=$1',
      [routineSlug],
    )).rows[0]).toEqual({
      status: 'production',
      enabled: true,
      owner_issuer: 'urn:sulla:desktop',
      owner_subject: 'local-owner',
      use_case_file_id: FILE,
      use_case_version_id: V1,
    });

    await f.db.query('UPDATE workflows SET enabled=FALSE WHERE id=$1', [routineSlug]);
    await service.scan();

    expect((await f.db.query('SELECT status,enabled FROM workflows WHERE id=$1', [routineSlug])).rows[0])
      .toEqual({ status: 'production', enabled: false });
  });

  // Story: A Files publish resync triggered while another scan is already running coalesces into a follow-up scan instead of being dropped
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #4352 MF-8
  // Catches: concurrent SullaUseCaseFiles.scan() returning early and missing a newly published workflow until a later timer tick
  it('coalesces a concurrent scan request so a workflow published mid-scan is projected before both callers resolve', async() => {
    const schedule = { archiveWorkflow: vi.fn(async() => {}), refresh: vi.fn(async() => {}) };
    publish(FILE, 'Use Cases/workflows/first-routine/workflow.yaml', V1,
      'name: First routine\nversion: 1.0.0\nnodes: []\nedges: []\n');
    const service = new SullaUseCaseFiles(files, undefined, undefined, undefined, undefined, schedule);
    let secondScan: Promise<void> | undefined;
    f.beforeTransaction = async() => {
      f.beforeTransaction = undefined;
      publish(OTHER, 'Use Cases/workflows/second-routine/workflow.yaml', OTHER_V,
        'name: Second routine\nversion: 1.0.0\nnodes: []\nedges: []\n');
      secondScan = service.scan();
    };

    await service.scan();
    expect(secondScan).toBeDefined();
    await secondScan;

    const projectedIds = (await f.db.query('SELECT id FROM workflows ORDER BY id')).rows.map((r: any) => r.id);
    expect(projectedIds).toEqual(['first-routine', 'second-routine']);
  });
});

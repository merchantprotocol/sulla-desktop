// SPDX-License-Identifier: GPL-2.0-or-later
// Restart safety of a pending-migration agent registration. Each "restart" is a brand-new
// SullaUseCaseFiles over durable state only: agent definitions on real SQL (PGlite) and the real
// modelRouter/WorkerModelRouting mapping logic over a persisted settings store. Faked boundaries:
// the Files HTTP API, provider subscription validation, and the settings store's storage.
import { createHash } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  db: undefined as any,
  settings: new Map<string, unknown>(),
  failSettingsWrites: 0,
  beforeTransaction: undefined as undefined | (() => Promise<void>),
}));

vi.mock('electron', () => ({ Notification: { isSupported: () => false } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() } } }));
vi.mock('@pkg/agent/database/PostgresClient', () => {
  const run = async(text: string, params: any[] = []) => { const r = await f.db.query(text, params); return { rows: r.rows, rowCount: r.affectedRows ?? null } };
  return { postgresClient: {
    isConnected: () => true,
    onAvailable: () => () => undefined,
    detached: async(work: () => Promise<unknown>) => work(),
    withStatementTimeout: async(_timeoutMs: number, work: () => Promise<unknown>) => work(),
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
      await f.beforeTransaction?.();
      await f.db.query('BEGIN');
      try { const result = await work({ query: run }); await f.db.query('COMMIT'); return result } catch (error) { await f.db.query('ROLLBACK'); throw error }
    },
  } };
});
vi.mock('../../../services/ModelProviderService', () => ({ getModelProviderService: () => ({
  getAvailableProviders: async() => [
    { id: 'grok', connected: true, selectable: true, accessMethod: 'oauth' },
    { id: 'codex', connected: true, selectable: true, accessMethod: 'subscription' },
  ],
  getModelsForProvider: async(provider: string) => provider === 'grok'
    ? [{ id: 'grok-4.7', source: 'provider-api' }]
    : [{ id: 'gpt-6-luna', source: 'provider-api', efforts: [{ id: 'max' }] }],
}) }));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => {
  const routingQuery = async(text: string, params: any[] = []) => {
    const result = await f.db.query(text, params);
    return { rows: result.rows, rowCount: result.affectedRows ?? null };
  };
  return { SullaSettingsModel: {
    get: vi.fn(async(key: string, fallback: unknown) => {
      if (!f.settings.has(key) && key === 'modelRouting') f.settings.set(key, structuredClone(fallback));
      return structuredClone(f.settings.has(key) ? f.settings.get(key) : fallback);
    }),
    set: vi.fn(async(key: string, value: unknown) => {
      if (f.failSettingsWrites > 0) { f.failSettingsWrites--; throw new Error('settings store temporarily unavailable') }
      f.settings.set(key, structuredClone(value));
    }),
    projectModelRouting: vi.fn(async(project: (client: any, current: unknown) => Promise<unknown>) => {
      await f.beforeTransaction?.();
      await f.db.query('BEGIN');
      try {
        // The real settings model reads the locked routing row inside the transaction.
        const current = structuredClone(f.settings.get('modelRouting'));
        const next = await project({ query: routingQuery }, current);
        await f.db.query('COMMIT');
        f.settings.set('modelRouting', structuredClone(next));
      } catch (error) {
        await f.db.query('ROLLBACK');
        throw error;
      }
    }),
  } };
});
vi.mock('@pkg/agent/languagemodels/index', () => ({ PROVIDER_FACTORIES: { grok: {}, codex: {}, 'claude-code': {} } }));
vi.mock('@pkg/agent/services/IntegrationService', () => ({ getIntegrationService: () => ({ onValueChange: vi.fn() }) }));
vi.mock('@pkg/agent/memory/MemoryPackLoader', () => ({ installMemoryPackForSkill: vi.fn(), listPacks: vi.fn(async() => []), uninstallPack: vi.fn() }));
vi.mock('@pkg/agent/database/registry/SkillsRegistry', () => ({ skillsRegistry: { invalidate: vi.fn() } }));
vi.mock('@pkg/agent/database/repositories/UseCaseRemovalRepository', () => ({ UseCaseRemovalRepository: class { async listRemoved() { return [] } } }));
vi.mock('@pkg/main/marketplace/databaseArtifacts', () => ({ readDatabaseArtifact: vi.fn(async() => { throw new Error('legacy export must not run') }) }));

import { modelRouter, recommendedState } from '@pkg/agent/languagemodels/modelRouter';
import { withWorkerBindingWrite } from '@pkg/agent/languagemodels/workerBindingAuthority';
import { agentDefinitionService } from '@pkg/agent/services/AgentDefinitionService';
import { workerModelRouting } from '@pkg/agent/services/WorkerModelRouting';
import { SullaUseCaseFiles } from '@pkg/main/sullaUseCaseFiles';
import { UseCaseContentRequest } from '../../Support/UseCaseContentRequest';

const SCHEMA = `
  CREATE TABLE use_case_files_state (singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton), initial_export_completed_at TIMESTAMPTZ, last_scan_at TIMESTAMPTZ, last_error TEXT);
  INSERT INTO use_case_files_state(singleton) VALUES (TRUE);
  CREATE TABLE use_case_files_export_ledger (
    package_key TEXT PRIMARY KEY, artifact_hash TEXT NOT NULL, anchor_file_id UUID, anchor_version_id UUID,
    completed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE skill_definitions (
    slug TEXT PRIMARY KEY, enabled BOOLEAN NOT NULL DEFAULT TRUE, deleted_at TIMESTAMPTZ,
    frontmatter JSONB NOT NULL DEFAULT '{}'::jsonb, use_case_file_id UUID, use_case_version_id UUID, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE workflows (
    id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'draft', enabled BOOLEAN NOT NULL DEFAULT TRUE,
    use_case_file_id UUID, use_case_version_id UUID, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE function_definitions (
    slug TEXT PRIMARY KEY, enabled BOOLEAN NOT NULL DEFAULT TRUE, use_case_file_id UUID, use_case_version_id UUID, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE recipe_definitions (
    slug TEXT PRIMARY KEY, enabled BOOLEAN NOT NULL DEFAULT TRUE, use_case_file_id UUID, use_case_version_id UUID, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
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
`;

const SLUG = 'qa-chat-grok-20261117';
const FILE = '6c6bc5bd-80ee-492e-b090-1b2f2735dbc0';
const V1 = '99786748-b1a9-4765-bfe7-5bd05e0f146b';
const ROOT_PATH = `Use Cases/agents/${ SLUG }/agent.yaml`;
const V2 = '0f6e1a52-6d7b-4c1e-9a43-2f1d8b0c7e11';
const manifestFor = (model?: string) => `slug: ${ SLUG }\nname: QA chat Grok\n${ model ? `provider: grok\nmodel: ${ model }\n` : '' }systemPrompt: Answer MENU_AGENT_OK.\n`;
let MANIFEST = manifestFor('grok-4.7');
let version = V1;
let audits: string[] = [];
/** The stable registration identity for this slug and root file, independent of version. */
const AGENT_ID = `agent-${ createHash('sha256').update(`sulla-use-case-agent\0${ SLUG }\0${ FILE }`).digest('hex').slice(0, 32) }`;

async function files(endpoint: string, init: RequestInit = {}): Promise<Response> {
  if (endpoint === '/v1/local/system-areas') return Response.json([{ id: 'home', systemArea: 'sulla' }]);
  if (endpoint.startsWith('/v1/files?')) return Response.json([{ id: FILE, path: ROOT_PATH, published_version_id: version }]);
  if (endpoint.startsWith('/v1/files/publish-requests?')) return Response.json({ requests: [] });
  if (endpoint === `/v1/files/${ FILE }`) return Response.json({ id: FILE, path: ROOT_PATH, published_version_id: version });
  if (UseCaseContentRequest.parse(endpoint)?.fileId === FILE) return new Response(MANIFEST, { status: 200 });
  if (endpoint === '/v1/local/system-areas/audit') { audits.push(String(init.body ?? '')); return Response.json({ ok: true }) }
  return Response.json({ error: `unexpected ${ endpoint }` }, { status: 500 });
}

const binding = async() => (await modelRouter.getEditableState()).workerBindings?.[SLUG] as any;
const agent = async() => (await f.db.query('SELECT * FROM agent_definitions WHERE slug=$1', [SLUG])).rows[0];
const scanners: SullaUseCaseFiles[] = [];
const workflowSchedule = {
  archiveWorkflow: async(_workflowId: string): Promise<void> => {},
  refresh: async(): Promise<void> => {},
};
const restart = () => {
  const service = new SullaUseCaseFiles(files, undefined, undefined, undefined, undefined, workflowSchedule);
  scanners.push(service);
  return service;
};
const lastAuditDetailsMessage = () => {
  const latest = audits.at(-1);
  if (!latest) return '(no audit was written)';
  try { return JSON.parse(latest).details?.message ?? '(last audit has no details.message)' }
  catch { return '(last audit body is not valid JSON)' }
};
async function expectSuccessfulScanWithAuditContext() {
  const error = await restart().scan().then(() => undefined, rejection => rejection);
  expect(error, `last audit details.message: ${ lastAuditDetailsMessage() }`).toBeUndefined();
}
async function expectRejectedScanWithAuditContext(expected: RegExp) {
  const error = await restart().scan().then(() => undefined, rejection => rejection);
  const message = error instanceof Error ? error.message : error === undefined ? undefined : String(error);
  expect(message, `last audit details.message: ${ lastAuditDetailsMessage() }`).toMatch(expected);
}
const legacyMarker = () => ({
  editToken: 'legacy-package-token', agentId: AGENT_ID, revision: 1,
  connections: { grok: 'grok-oauth-account' }, candidates: [{ provider: 'grok', model: 'grok-4.7' }],
  filePublication: { fileId: FILE, versionId: V1, revision: 1 }, pendingPublication: { fileId: FILE, versionId: V1 },
});
async function seedLegacyMarker(mapping = legacyMarker()) {
  await withWorkerBindingWrite(() => modelRouter.addWorkerBindingIfAbsent(SLUG, mapping as any));
  return mapping;
}
async function insertRacer() {
  await f.db.query(`INSERT INTO agent_definitions(id,slug,name,status,enabled,model,source_kind,user_edited) VALUES ('agent-racer','${ SLUG }','Racer','production',TRUE,'grok-4.5','marketplace',TRUE)`);
}
/**
 * A definition already committed from this root file at `versionId`, holding exactly what that publication
 * projects. Since #4499 an unedited linked row whose content differs from its publication is re-projected on
 * scan, so a bare provenance-only row would not model a committed definition.
 */
async function insertCommittedDefinition(versionId: string) {
  await f.db.query(`INSERT INTO agent_definitions(id,slug,name,status,enabled,source_kind,system_prompt,prompt_content,provider,model_slot,use_case_file_id,use_case_version_id)
    VALUES ($1,$2,'QA chat Grok','production',TRUE,'local','Answer MENU_AGENT_OK.','Answer MENU_AGENT_OK.','grok','primary',$3,$4)`, [AGENT_ID, SLUG, FILE, versionId]);
}
async function seedLegacyMarkerWithCompetingDefinition() {
  const marker = await seedLegacyMarker();
  await insertRacer();
  return marker;
}

beforeAll(async() => { f.db = new PGlite() }, 60_000);
afterAll(async() => { await f.db?.close() });
afterEach(() => {
  for (const scanner of scanners) scanner.stop();
  scanners.length = 0;
});

beforeEach(async() => {
  await f.db.exec('DROP TABLE IF EXISTS use_case_files_export_ledger, use_case_files_state, agent_definitions, skill_definitions, workflows, function_definitions, recipe_definitions;');
  await f.db.exec(SCHEMA);
  f.settings.clear(); f.settings.set('modelRouting', recommendedState()); f.failSettingsWrites = 0; f.beforeTransaction = undefined; version = V1; audits = []; MANIFEST = manifestFor('grok-4.7');
  vi.spyOn(workerModelRouting, 'validateSubscriptionCandidates').mockResolvedValue({ grok: 'grok-oauth-account' });
  vi.spyOn(workerModelRouting, 'subscriptionConnections').mockResolvedValue({ grok: 'grok-oauth-account' });
  // Definition lookup for new routes reads the same SQL rows.
  vi.spyOn(agentDefinitionService, 'findBySlug').mockImplementation(async(slug: string) => (await f.db.query('SELECT * FROM agent_definitions WHERE slug=$1', [slug])).rows[0] ?? null);
});

describe('pending registration recovery across an app restart', () => {
  /** Pre-migration marker persisted by an older two-phase scan, with another source owning the slug. */

  // Story: A desktop owner keeps the winning agent and removes only a stale Use Case mapping after restart.
  // Asked: 2026-12-08 · Source: published-agents-runtime-sync task brief
  // Catches: recovery deleting the winner or retaining a marked mapping that belongs to another definition.
  // risk: data-integrity
  it('removes exactly a stale legacy mapping after restart and keeps the winning definition', async() => {
    const stale = await seedLegacyMarkerWithCompetingDefinition();
    const racer = await agent();
    await expect(restart().scan()).rejects.toThrow('Use Case activation will retry');
    expect(await binding()).toBeUndefined();
    expect(await agent()).toEqual(racer);
    expect(stale.agentId).not.toBe(racer.id);
  });

  // Story: A desktop owner can recover a stale model mapping after a transient settings outage without deleting the winner.
  // Asked: 2026-12-08 · Source: published-agents-runtime-sync task brief
  // Catches: a failed marker removal being hidden or retried against the wrong definition.
  // risk: data-integrity
  it('keeps failing visibly while legacy-marker removal fails, then repairs it', async() => {
    const stale = await seedLegacyMarkerWithCompetingDefinition();
    const racer = await agent();
    f.failSettingsWrites = 1;
    await expect(restart().scan()).rejects.toThrow('settings store temporarily unavailable');
    expect(await binding()).toEqual(stale);
    expect(await agent()).toEqual(racer);
    await expect(restart().scan()).rejects.toThrow('Use Case activation will retry');
    expect(await binding()).toBeUndefined();
    expect(await agent()).toEqual(racer);
  });

  // Story: A desktop owner’s saved model choice remains theirs after restart, even if an older migration marker exists.
  // Asked: 2026-12-08 · Source: published-agents-runtime-sync task brief
  // Catches: recovery removing an owner-edited mapping while cleaning a stale legacy marker.
  // risk: data-integrity
  it("preserves the owner's newer mapping saved before the restart", async() => {
    const stale = await seedLegacyMarkerWithCompetingDefinition();
    // The owner saves a mapping for the winning agent in AI Models (exact compare-and-set).
    await withWorkerBindingWrite(() => modelRouter.replaceWorkerBinding(SLUG, 'agent-racer',
      { token: '', revision: 0, entry: { agentId: stale.agentId, editToken: stale.editToken, revision: stale.revision } },
      { editToken: 'owner-token', connections: { grok: 'grok-oauth-account' }, candidates: [{ provider: 'grok', model: 'grok-4.5' }] }));
    const owner = await binding();
    await expect(restart().scan()).rejects.toThrow('Use Case activation will retry');
    expect(await binding()).toEqual(owner);
    expect(await agent()).toMatchObject({ id: 'agent-racer', source_kind: 'marketplace' });
    expect(owner).toMatchObject({ agentId: 'agent-racer', editToken: 'owner-token' });
    expect(owner).not.toHaveProperty('pendingPublication');
  });

  // Story: A desktop owner’s disabled agent stays disabled when restart recovery settles its exact legacy publication marker.
  // Asked: 2026-12-08 · Source: published-agents-runtime-sync task brief
  // Catches: legacy-marker settlement re-enabling or otherwise mutating the owner’s agent row.
  // risk: data-integrity
  it('settles a legacy marker for an already-committed definition without touching the row or mapping', async() => {
    const marked = await seedLegacyMarker();
    await insertCommittedDefinition(V1);
    expect(await binding()).toEqual(marked);
    // The owner then disables the agent.
    await f.db.query(`UPDATE agent_definitions SET enabled=FALSE,status='draft' WHERE slug=$1`, [SLUG]);
    const disabled = await agent();
    const { pendingPublication: _marker, ...mapping } = await binding();

    await restart().scan();
    expect(await agent()).toEqual(disabled);
    expect(await binding()).toEqual(mapping);
  });

  // Story: A desktop owner can recover a published agent left behind by an older interrupted registration, so the package becomes usable.
  // Asked: 2026-12-08 · Source: published-agents-runtime-sync task brief
  // Catches: a published version remaining stuck behind its own legacy marker when its definition row is absent.
  // risk: data-integrity
  it('recovers an absent definition behind a matching legacy publication marker', async() => {
    const marked = await seedLegacyMarker();

    await expectSuccessfulScanWithAuditContext();

    const registered = await agent();
    expect(registered).toMatchObject({ id: marked.agentId, use_case_file_id: FILE, use_case_version_id: V1 });
    expect(await binding()).not.toHaveProperty('pendingPublication');
    await expect(workerModelRouting.newRoute(SLUG)).resolves.toMatchObject({ agentId: marked.agentId, candidates: [{ provider: 'grok', model: 'grok-4.7' }] });
  });

  it('settles a marker only on the exact entry it was written with', async() => {
    const marked = { editToken: 'package-token', agentId: 'agent-package', revision: 1, connections: { grok: 'grok-oauth-account' }, candidates: [{ provider: 'grok', model: 'grok-4.7' }], pendingPublication: { fileId: FILE, versionId: V1 } };
    await withWorkerBindingWrite(() => modelRouter.addWorkerBindingIfAbsent(SLUG, marked as any));
    expect(await withWorkerBindingWrite(() => modelRouter.clearPendingPublication(SLUG, 'agent-package', { editToken: 'other-token', revision: 1 }))).toBe(false);
    expect(await withWorkerBindingWrite(() => modelRouter.clearPendingPublication(SLUG, 'agent-package', { editToken: 'package-token', revision: 2 }))).toBe(false);
    expect(await withWorkerBindingWrite(() => modelRouter.clearPendingPublication(SLUG, 'agent-other', { editToken: 'package-token', revision: 1 }))).toBe(false);
    expect(await binding()).toEqual(marked);
    expect(await withWorkerBindingWrite(() => modelRouter.clearPendingPublication(SLUG, 'agent-package', { editToken: 'package-token', revision: 1 }))).toBe(true);
    const { pendingPublication: _marker, ...settled } = marked;
    expect(await binding()).toEqual(settled);
  });

  describe('a marked mapping from a different publication of the same agent', () => {
    /** V1 (grok-4.7) left a legacy marker before V2 (grok-4.5) was published. */
    async function interruptedV1() {
      const stale = await seedLegacyMarker();
      expect(stale).toMatchObject({ agentId: AGENT_ID, candidates: [{ provider: 'grok', model: 'grok-4.7' }], pendingPublication: { fileId: FILE, versionId: V1 } });
      expect(await agent()).toBeUndefined();
      return stale;
    }
    /** The same root file is then published at V2 with a different model. */
    const publishV2 = () => { version = V2; MANIFEST = manifestFor('grok-4.5') };

    it('is never adopted for the new version, across restarts, and nothing is registered until the owner resolves it', async() => {
      const stale = await interruptedV1();
      publishV2();
      await expectRejectedScanWithAuditContext(/unsettled model mapping from a different publication needs the owner's decision in AI Models/);
      await expectRejectedScanWithAuditContext(/unsettled model mapping from a different publication needs the owner's decision in AI Models/);
      expect(await agent()).toBeUndefined();
      expect(await binding()).toEqual(stale);

      // The owner removes the stale mapping in AI Models (exact compare-and-set); V2 then registers with its own pin.
      await withWorkerBindingWrite(() => modelRouter.replaceWorkerBinding(SLUG, AGENT_ID, { token: stale.editToken, revision: stale.revision }, null));
      await expectSuccessfulScanWithAuditContext();
      expect(await agent()).toMatchObject({ id: AGENT_ID, use_case_version_id: V2 });
      await expectSuccessfulScanWithAuditContext();
      expect(await binding()).toMatchObject({ agentId: AGENT_ID, candidates: [{ provider: 'grok', model: 'grok-4.5' }] });
      expect(await binding()).not.toHaveProperty('pendingPublication');
    });

    // Story: A desktop owner resolves a stale publication marker before V2 can register or run.
    // Asked: 2026-12-08 · Source: published-agents-runtime-sync task brief
    // Catches: a different-publication marker appearing during the serialized write being reported as a generic retry.
    // risk: data-integrity
    it('surfaces owner resolution when a stale marker appears after the pre-check', async() => {
      publishV2();
      const v1Mapping = { editToken: 'v1-token', agentId: AGENT_ID, revision: 1, connections: { grok: 'grok-oauth-account' }, candidates: [{ provider: 'grok', model: 'grok-4.7' }], pendingPublication: { fileId: FILE, versionId: V1 } };
      // A concurrent V1 registration lands its marked mapping between the pre-check and this write.
      vi.mocked(workerModelRouting.validateSubscriptionCandidates).mockImplementationOnce(async() => {
        await withWorkerBindingWrite(() => modelRouter.addWorkerBindingIfAbsent(SLUG, v1Mapping as any));
        return { grok: 'grok-oauth-account' };
      });
      await expect(restart().scan()).rejects.toThrow(/unsettled model mapping from a different publication needs the owner's decision in AI Models/);
      expect(JSON.parse(audits.at(-1)!)).toMatchObject({ fileId: FILE, versionId: V2, action: 'use-case-index-error' });
      expect(await binding()).toEqual(v1Mapping);
      expect(await agent()).toBeUndefined();
    });

    it('keeps the marker and the mapping, and fails visibly, when the registered definition has different provenance', async() => {
      // The definition with the same id is already registered at V2; the leftover mapping is marked for V1.
      publishV2();
      await insertCommittedDefinition(V2);
      const v1Mapping = { editToken: 'v1-token', agentId: AGENT_ID, revision: 1, connections: { grok: 'grok-oauth-account' }, candidates: [{ provider: 'grok', model: 'grok-4.7' }], pendingPublication: { fileId: FILE, versionId: V1 } };
      await withWorkerBindingWrite(() => modelRouter.addWorkerBindingIfAbsent(SLUG, v1Mapping as any));
      const row = await agent();

      await expect(restart().scan()).rejects.toThrow(/unsettled model mapping from a different publication needs the owner's decision in AI Models/);
      await expect(restart().scan()).rejects.toThrow(/unsettled model mapping from a different publication needs the owner's decision in AI Models/);
      expect(await binding()).toEqual(v1Mapping);
      expect(await agent()).toEqual(row);

      // An explicit owner edit drops the marker and resolves it; the owner's mapping is then left alone.
      await withWorkerBindingWrite(() => modelRouter.replaceWorkerBinding(SLUG, AGENT_ID, { token: 'v1-token', revision: 1 },
        { editToken: 'owner-token', connections: { grok: 'grok-oauth-account' }, candidates: [{ provider: 'grok', model: 'grok-4.5' }] }));
      const owner = await binding();
      await restart().scan();
      expect(await binding()).toEqual(owner);
      expect(await agent()).toEqual(row);
    });

    it('the serialized mapping write itself never adopts a marked mapping for another publication', async() => {
      const mapping = (extra: Record<string, unknown> = {}) => ({ editToken: 'token', agentId: AGENT_ID, revision: 1, connections: {}, candidates: [{ provider: 'grok', model: 'grok-4.5' }], ...extra }) as any;
      const v1 = mapping({ editToken: 'v1-token', candidates: [{ provider: 'grok', model: 'grok-4.7' }], pendingPublication: { fileId: FILE, versionId: V1 } });
      await withWorkerBindingWrite(() => modelRouter.addWorkerBindingIfAbsent(SLUG, v1));
      const add = (binding: any) => withWorkerBindingWrite(() => modelRouter.addWorkerBindingIfAbsent(SLUG, binding));
      await expect(add(mapping({ pendingPublication: { fileId: FILE, versionId: V2 } }))).rejects.toThrow(/another publication/);
      await expect(add(mapping({ pendingPublication: { fileId: 'a1b2c3d4-0000-4000-8000-000000000001', versionId: V1 } }))).rejects.toThrow(/another publication/);
      await expect(add(mapping())).rejects.toThrow(/another publication/);
      expect(await add(mapping({ pendingPublication: { fileId: FILE, versionId: V1 } }))).toBe(false);
      expect(await binding()).toEqual(v1);
    });

    it('blocks a published V2 without a model pin from registering over the interrupted V1 mapping', async() => {
      const stale = await interruptedV1();
      version = V2; MANIFEST = manifestFor();
      await expect(restart().scan()).rejects.toThrow(/unsettled model mapping from a different publication needs the owner's decision in AI Models/);
      expect(await agent()).toBeUndefined();
      expect(await binding()).toEqual(stale);
      await expect(workerModelRouting.newRoute(SLUG)).resolves.toBeUndefined();
    });

    it('a same-id definition with other provenance cannot launch the marked mapping or fall back to another model', async() => {
      await f.db.query(`INSERT INTO agent_definitions(id,slug,name,status,enabled,source_kind,use_case_file_id,use_case_version_id) VALUES ($1,$2,'QA chat Grok','production',TRUE,'local',$3,$4)`, [AGENT_ID, SLUG, FILE, V2]);
      await withWorkerBindingWrite(() => modelRouter.addWorkerBindingIfAbsent(SLUG, { editToken: 'v1-token', agentId: AGENT_ID, revision: 1, connections: {}, candidates: [{ provider: 'grok', model: 'grok-4.7' }], pendingPublication: { fileId: FILE, versionId: V1 } } as any));
      await expect(workerModelRouting.newRoute(SLUG)).rejects.toThrow(/still being registered/);
    });

    it('a V1 marker racing the atomic projection prevents the V2 definition from registering or running', async() => {
      version = V2; MANIFEST = manifestFor('grok-4.5');
      const v1Mapping = { ...legacyMarker(), editToken: 'v1-token' };
      // A durable V1 marker appears at the serialized settings-write boundary, after the read-only
      // eligibility check but before the V2 definition projection is committed.
      f.beforeTransaction = async() => {
        f.beforeTransaction = undefined;
        const current = structuredClone(f.settings.get('modelRouting') as Record<string, any>);
        f.settings.set('modelRouting', {
          ...current,
          workerBindings: { ...(current.workerBindings ?? {}), [SLUG]: v1Mapping },
        });
      };
      await expect(restart().scan()).rejects.toThrow(/unsettled model mapping from a different publication needs the owner's decision in AI Models/);
      expect(await agent()).toBeUndefined();
      expect(await binding()).toMatchObject({ pendingPublication: { fileId: FILE, versionId: V1 } });
      await expect(workerModelRouting.newRoute(SLUG)).resolves.toBeUndefined();
      // The next scan reports the publication mismatch instead of adopting the stale mapping.
      await expect(restart().scan()).rejects.toThrow(/unsettled model mapping from a different publication needs the owner's decision in AI Models/);
      await expect(workerModelRouting.newRoute(SLUG)).resolves.toBeUndefined();
    });

    // Since #4573 a newly approved publication owns the agent's model: it replaces an earlier unmarked
    // mapping (compare-and-set over the observed entry) instead of keeping it.
    it('is not blocked by an unmarked owner-saved mapping, which the new publication replaces', async() => {
      const owner = { editToken: 'owner-token', agentId: AGENT_ID, revision: 3, connections: { grok: 'grok-oauth-account' }, candidates: [{ provider: 'grok', model: 'grok-4.5' }] };
      await withWorkerBindingWrite(() => modelRouter.addWorkerBindingIfAbsent(SLUG, owner as any));
      await expectSuccessfulScanWithAuditContext();
      expect(await agent()).toMatchObject({ id: AGENT_ID, use_case_version_id: V1 });
      const published = await binding();
      expect(published).toMatchObject({
        agentId: AGENT_ID, revision: owner.revision + 1, connections: owner.connections,
        candidates: [{ provider: 'grok', model: 'grok-4.7' }], filePublication: { fileId: FILE, versionId: V1 },
      });
      expect(published.editToken).not.toBe(owner.editToken);
      expect(published).not.toHaveProperty('pendingPublication');
    });
  });

  // Story: A desktop owner’s exact legacy model mapping is not runnable until marker settlement succeeds after restart.
  // Asked: 2026-12-08 · Source: published-agents-runtime-sync task brief
  // Catches: a transient failure to persist marker settlement exposing an unsettled agent route.
  // risk: data-integrity
  it('fails closed when settling an exact legacy marker fails, then resumes the committed definition', async() => {
    const marked = await seedLegacyMarker();
    await f.db.query(`INSERT INTO agent_definitions(id,slug,name,status,enabled,source_kind,use_case_file_id,use_case_version_id)
      VALUES ($1,$2,'QA chat Grok','production',TRUE,'local',$3,$4)`, [AGENT_ID, SLUG, FILE, V1]);
    f.failSettingsWrites = 1;
    await expect(restart().scan()).rejects.toThrow('settings store temporarily unavailable');
    expect(await binding()).toEqual(marked);
    await expect(workerModelRouting.newRoute(SLUG)).rejects.toThrow(/still being registered/);
    await restart().scan();
    expect(await binding()).not.toHaveProperty('pendingPublication');
    await expect(workerModelRouting.newRoute(SLUG)).resolves.toMatchObject({ agentId: AGENT_ID, candidates: [{ provider: 'grok', model: 'grok-4.7' }] });
  });

  // Story: A desktop owner can use a newly published agent once its mapping and runtime definition commit together.
  // Asked: 2026-12-08 · Source: published-agents-runtime-sync task brief
  // Catches: a successful registration being treated as pending or exposing a mapping without its definition.
  // risk: data-integrity
  it('leaves an ordinary successful registration with a plain mapping', async() => {
    await restart().scan();
    const registered = await agent();
    expect(await binding()).toMatchObject({ agentId: registered.id, revision: 1, candidates: [{ provider: 'grok', model: 'grok-4.7' }] });
    expect(await binding()).not.toHaveProperty('pendingPublication');
  });
});

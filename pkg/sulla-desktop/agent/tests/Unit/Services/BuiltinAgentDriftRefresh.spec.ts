// SPDX-License-Identifier: GPL-2.0-or-later
// Built-in agent drift: after an upgrade an untouched installed built-in must match the
// shipped bundle, while anything the human customized stays exactly as they left it.
// Real seeder, real model, real refresh policy and provenance repository; only the database
// is an in-memory fake (agent_definitions + the Files export ledger/state tables).
import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { AgentDefinitionTableFake } from '../../Support/AgentDefinitionTableFake';

import type { BuiltinAgentSpec, BuiltinManagedContent } from '@pkg/agent/builtinAgents/index';
import { BuiltinAgentRefreshPolicy } from '@pkg/agent/builtinAgents/BuiltinAgentRefreshPolicy';
import { getBuiltinAgentSpecs, renderBuiltinAgent } from '@pkg/agent/builtinAgents/index';
import { seedBuiltinAgents } from '@pkg/agent/builtinAgents/seedBuiltinAgents';
import { AgentDefinitionModel } from '@pkg/agent/database/models/AgentDefinitionModel';
import { BuiltinAgentFilesProvenanceRepository } from '@pkg/agent/database/repositories/BuiltinAgentFilesProvenanceRepository';

interface LedgerRow { package_key: string; anchor_file_id: string | null; anchor_version_id: string | null; completed_at: Date | null }

class FakeDb {
  readonly table = new AgentDefinitionTableFake();
  ledger: LedgerRow[] = [];
  /** null = use_case_files_state has no row; Date = initial export completed. */
  initialExportCompletedAt: Date | null = null;
  missingTables = false;
  readonly inserted: { packageKey: string; fileId: string; versionId: string }[] = [];
  /** Number of INSERT statements sent to the ledger (a multi-row insert counts once). */
  insertStatements = 0;
  /** Make the ledger INSERT throw (a transient database failure). */
  failLedgerInsert = false;

  query = async(sql: string, params: unknown[] = []): Promise<any[]> => {
    if (sql.includes('FROM use_case_files_export_ledger')) {
      if (this.missingTables) throw Object.assign(new Error('relation "use_case_files_export_ledger" does not exist'), { code: '42P01' });
      const keys = params[0] as string[];
      return this.ledger.filter(row => keys.includes(row.package_key));
    }
    if (sql.includes('INSERT INTO use_case_files_export_ledger')) {
      if (this.missingTables) throw Object.assign(new Error('relation "use_case_files_export_ledger" does not exist'), { code: '42P01' });
      if (this.failLedgerInsert) throw new Error('connection terminated unexpectedly');
      this.insertStatements++;
      // Params: [firstKey, artifactHash, fileId, versionId, ...otherKeys] for one multi-row statement.
      const [firstKey, , fileId, versionId, ...otherKeys] = params as string[];
      for (const packageKey of [firstKey, ...otherKeys]) {
        if (this.ledger.some(row => row.package_key === packageKey)) continue;
        this.ledger.push({ package_key: packageKey, anchor_file_id: fileId, anchor_version_id: versionId, completed_at: new Date() });
        this.inserted.push({ packageKey, fileId, versionId });
      }
      return [];
    }
    return this.table.query(sql, params);
  };

  queryOne = async(sql: string, params: unknown[] = []): Promise<any | null> => {
    if (sql.includes('FROM use_case_files_state')) {
      if (this.missingTables) throw Object.assign(new Error('relation "use_case_files_state" does not exist'), { code: '42P01' });
      return this.initialExportCompletedAt ? { initial_export_completed_at: this.initialExportCompletedAt } : null;
    }
    return this.table.queryOne(sql, params);
  };
}

const state = vi.hoisted(() => ({ db: null as unknown as { query: any; queryOne: any } }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({
  postgresClient: {
    query:    (sql: string, params?: unknown[]) => state.db.query(sql, params),
    queryOne: (sql: string, params?: unknown[]) => state.db.queryOne(sql, params),
  },
}));
vi.mock('@pkg/agent/useCases/RedisUseCaseChangePublisherFactory', () => ({
  RedisUseCaseChangePublisherFactory: class { create() { return { announce() {} } } },
}));

const publisher = { announce() {} };
const GIT = { name: '', email: '' };
const FILE_ID = '11111111-1111-4111-8111-111111111111';
const VERSION_ID = '22222222-2222-4222-8222-222222222222';
const STALE = 'Worktrees only at /mnt/worktrees/<repo>-<branch-slug>. UI tests: /mnt/worktrees/<repo>-uitest-<goal-slug>.';

let fake: FakeDb;
let repo: BuiltinAgentFilesProvenanceRepository;
let policy: BuiltinAgentRefreshPolicy;
let recordSpy: MockInstance<BuiltinAgentFilesProvenanceRepository['recordSupersededExport']>;

function spec(overrides: Partial<BuiltinAgentSpec> = {}): BuiltinAgentSpec {
  return {
    slug:        'qa-manager',
    name:        'QA Manager',
    description: 'Plans.',
    provider:    null,
    modelSlot:   'primary',
    card:        { whenToCall: 'when', whenNotToCall: 'not', send: 'send', returns: 'returns', costTier: 'high', canCall: ['*'], frontDoor: true },
    config:      { role: 'lead', type: 'lead' },
    prompt:      'Fresh prompt without any path notes.',
    ...overrides,
  };
}
const stale = (overrides: Partial<BuiltinAgentSpec> = {}) => spec({ prompt: `Old prompt. ${ STALE }`, ...overrides });

/** builtin_hash exactly as pre-#2744 builds wrote it: sha256 of the raw bundle content. */
function legacyHash(content: BuiltinManagedContent): string {
  const fields = ['name', 'description', 'system_prompt', 'prompt_content', 'soul_content', 'goals_content', 'prompt_files',
    'allowed_tools', 'skill_refs', 'routine_refs', 'model_priority', 'provider', 'model', 'model_slot', 'config',
    'when_to_call', 'when_not_to_call', 'send', 'returns', 'cost_tier', 'can_call'] as const;
  const canonical = (value: unknown): string => Array.isArray(value)
    ? `[${ value.map(canonical).join(',') }]`
    : value && typeof value === 'object'
      ? `{${ Object.keys(value).sort().map(key => `${ JSON.stringify(key) }:${ canonical((value as any)[key]) }`).join(',') }}`
      : JSON.stringify(value ?? null);
  const picked: Record<string, unknown> = {};
  for (const field of fields) {
    const value = (content as any)[field];
    picked[field] = field === 'provider' || field === 'model' || field === 'model_slot' || field === 'cost_tier' ? (value || null) : value;
  }
  return `sha256:${ createHash('sha256').update(canonical(picked)).digest('hex') }`;
}

/** Install a built-in the way the seeder does, then optionally stamp the Dec 9 Files link. */
async function install(bundled: BuiltinAgentSpec, link = false) {
  await seedBuiltinAgents([bundled], policy);
  if (link) fake.table.write(bundled.slug, { use_case_file_id: FILE_ID, use_case_version_id: VERSION_ID });
}

/** Install a row the way a pre-#2744 build did: legacy `sha256:` hash of the raw content. */
async function installLegacy(bundled: BuiltinAgentSpec, hashed: { name?: string; can_call?: string[] } = {}) {
  const content = renderBuiltinAgent(bundled, '/tmp/qa-home', GIT);
  await AgentDefinitionModel.create({
    slug:          bundled.slug,
    name:          content.name,
    description:   content.description,
    systemPrompt:  content.system_prompt,
    promptContent: content.prompt_content,
    soulContent:   content.soul_content,
    goalsContent:  content.goals_content,
    promptFiles:   content.prompt_files,
    allowedTools:  content.allowed_tools,
    skillRefs:     content.skill_refs,
    routineRefs:   content.routine_refs,
    modelPriority: content.model_priority,
    provider:      content.provider,
    model:         content.model,
    modelSlot:     content.model_slot,
    config:        content.config,
    whenToCall:    content.when_to_call,
    whenNotToCall: content.when_not_to_call,
    send:          content.send,
    returns:       content.returns,
    costTier:      content.cost_tier,
    canCall:       content.can_call,
    isBuiltin:     true,
    builtinHash:   legacyHash({ ...content, ...hashed } as BuiltinManagedContent),
    status:        'production',
    enabled:       true,
    sourceKind:    'local',
    runLocation:   'container',
  }, publisher);
  // Old builds stored the bundle as written; today's model nulls the model fields and adds config.modelChoice on create.
  fake.table.write(bundled.slug, {
    config: content.config, provider: content.provider, model: content.model, model_slot: content.model_slot, model_priority: content.model_priority,
  });
  fake.table.ledger.add(bundled.slug);
}

beforeEach(() => {
  fake = new FakeDb();
  state.db = fake;
  repo = new BuiltinAgentFilesProvenanceRepository(fake);
  policy = new BuiltinAgentRefreshPolicy(repo);
  recordSpy = vi.spyOn(repo, 'recordSupersededExport');
});

// Story: After an upgrade every installed built-in matches the shipped bundle (no stale "/mnt/worktrees" text)
//        while any built-in the human customized is kept as-is.
// Asked: 2026-12-28 · Source: acceptance C3 of "/mnt/worktrees notice" (Memory/sulla/worktrees-path-notice/ACCEPTANCE.md)
// Catches: an untouched built-in stuck on old prompt text because of its Files link or old hash format, or a customized one overwritten.
describe('installed built-ins follow the bundle unless the human customized them', () => {
  it('refreshes an untouched auto-exported (ledger) row and drops the stale worktree text', async() => {
    await install(stale(), true);
    fake.ledger.push({ package_key: 'agents/qa-manager', anchor_file_id: FILE_ID, anchor_version_id: VERSION_ID, completed_at: new Date() });
    expect(fake.table.stored('qa-manager')!.prompt_content).toContain('/mnt/worktrees');

    const summary = await seedBuiltinAgents([spec()], policy);

    expect(summary.errors).toEqual([]);
    expect(summary.refreshed).toBe(1);
    const row = fake.table.stored('qa-manager')!;
    expect(row.prompt_content).toBe(spec().prompt);
    expect(JSON.stringify(row)).not.toContain('/mnt/worktrees');
    expect(recordSpy).not.toHaveBeenCalled();
  });

  it('refreshes an untouched pre-ledger auto-export and records the superseded export', async() => {
    await install(stale(), true);
    fake.initialExportCompletedAt = new Date('2026-12-09T00:00:00Z');

    const summary = await seedBuiltinAgents([spec()], policy);

    expect(summary.refreshed).toBe(1);
    expect(fake.table.stored('qa-manager')!.prompt_content).toBe(spec().prompt);
    expect(recordSpy).toHaveBeenCalledWith('qa-manager', FILE_ID, VERSION_ID);
    expect(fake.inserted).toEqual([{ packageKey: 'agents/qa-manager', fileId: FILE_ID, versionId: VERSION_ID }]);
  });

  it('keeps a row explicitly published through Sulla Files', async() => {
    await install(stale(), true);
    fake.ledger.push({ package_key: 'agents/qa-manager', anchor_file_id: '33333333-3333-4333-8333-333333333333', anchor_version_id: VERSION_ID, completed_at: new Date() });

    const summary = await seedBuiltinAgents([spec()], policy);

    expect(summary.refreshed).toBe(0);
    expect(summary.kept).toBe(1);
    expect(fake.table.stored('qa-manager')!.prompt_content).toBe(stale().prompt);
  });

  it.each([['with a Files link', true], ['without a Files link', false]])('keeps a Studio-edited (user_edited) row %s', async(_label, link) => {
    await install(stale(), link);
    fake.initialExportCompletedAt = new Date('2026-12-09T00:00:00Z');
    fake.table.write('qa-manager', { user_edited: true });

    const summary = await seedBuiltinAgents([spec()], policy);

    expect(summary.refreshed).toBe(0);
    expect(fake.table.stored('qa-manager')!.prompt_content).toBe(stale().prompt);
  });

  it('keeps a row whose content was changed by SQL so it no longer matches its builtin_hash', async() => {
    await install(stale(), true);
    fake.initialExportCompletedAt = new Date('2026-12-09T00:00:00Z');
    fake.table.write('qa-manager', { prompt_content: 'My own instructions.' });

    const summary = await seedBuiltinAgents([spec()], policy);

    expect(summary.refreshed).toBe(0);
    expect(fake.table.stored('qa-manager')!.prompt_content).toBe('My own instructions.');
    expect(recordSpy).not.toHaveBeenCalled();
  });

  it('refreshes a legacy sha256: row whose raw content still hashes to its stored hash', async() => {
    await installLegacy(stale());

    const summary = await seedBuiltinAgents([spec()], policy);

    expect(summary.errors).toEqual([]);
    expect(summary.refreshed).toBe(1);
    expect(fake.table.stored('qa-manager')!.prompt_content).toBe(spec().prompt);
    expect(String(fake.table.stored('qa-manager')!.builtin_hash)).toMatch(/^sha256-v2:/);
  });

  it('keeps a legacy sha256: row that was edited by SQL', async() => {
    await installLegacy(stale());
    fake.table.write('qa-manager', { prompt_content: 'Edited by hand.' });

    const summary = await seedBuiltinAgents([spec()], policy);

    expect(summary.refreshed).toBe(0);
    expect(fake.table.stored('qa-manager')!.prompt_content).toBe('Edited by hand.');
  });

  it('refreshes a legacy row hashed before migration 0174 renamed its name and can_call', async() => {
    const quickFixer = (prompt: string) => spec({ slug: 'quick-fixer', name: 'Quick Fixer', prompt, card: { ...spec().card, canCall: ['advisor'] } });
    // The row now carries the renamed identity; its hash was taken over the old names.
    await installLegacy(quickFixer(stale().prompt), { name: 'Codex LUNA Worker', can_call: ['opus-worker'] });

    const summary = await seedBuiltinAgents([quickFixer(spec().prompt)], policy);

    expect(summary.errors).toEqual([]);
    expect(summary.refreshed).toBe(1);
    expect(fake.table.stored('quick-fixer')!.prompt_content).toBe(spec().prompt);
  });

  it('refreshes a ui-test-manager row still carrying the Dec 9 worktree strings', async() => {
    const bundled = getBuiltinAgentSpecs().find(item => item.slug === 'ui-test-manager')!;
    await install({ ...bundled, prompt: `${ bundled.prompt }\n${ STALE }` }, true);
    fake.initialExportCompletedAt = new Date('2026-12-09T00:00:00Z');
    expect(fake.table.stored('ui-test-manager')!.prompt_content).toContain('/mnt/worktrees/<repo>-uitest-<goal-slug>');

    const summary = await seedBuiltinAgents([bundled], policy);

    expect(summary.errors).toEqual([]);
    expect(summary.refreshed).toBe(1);
    const text = JSON.stringify(fake.table.stored('ui-test-manager'));
    expect(text).not.toContain('/mnt/worktrees/<repo>-<branch-slug>');
    expect(text).not.toContain('/mnt/worktrees/<repo>-uitest-<goal-slug>');
  });

  // Story: An untouched pre-0186 auto-exported built-in is never left refreshed without its superseded-export ledger row
  //        (otherwise Files would overwrite the refreshed agent with its stale exported copy on the next boot).
  // Asked: 2026-12-28 · Source: Coding Manager brief "built-in drift" (reset-fix follow-ups, PR #4745)
  // Catches: the refresh committing while the ledger insert failed.
  it('keeps the old row when the superseded-export insert throws, then commits both on the next boot', async() => {
    await install(stale(), true);
    fake.initialExportCompletedAt = new Date('2026-12-09T00:00:00Z');
    const before = structuredClone(fake.table.stored('qa-manager')!);
    const updatesBefore = fake.table.updates.length;
    fake.failLedgerInsert = true;

    const failed = await seedBuiltinAgents([spec()], policy);

    expect(failed.refreshed).toBe(0);
    expect(failed.errors).toHaveLength(1);
    expect(failed.errors[0]).toContain('qa-manager');
    expect(fake.table.updates).toHaveLength(updatesBefore);
    expect(fake.table.stored('qa-manager')!.prompt_content).toBe(before.prompt_content);
    expect(fake.table.stored('qa-manager')!.builtin_hash).toBe(before.builtin_hash);
    expect(fake.ledger).toEqual([]);

    fake.failLedgerInsert = false;
    const retried = await seedBuiltinAgents([spec()], policy);

    expect(retried.errors).toEqual([]);
    expect(retried.refreshed).toBe(1);
    expect(fake.table.stored('qa-manager')!.prompt_content).toBe(spec().prompt);
    expect(fake.inserted).toEqual([{ packageKey: 'agents/qa-manager', fileId: FILE_ID, versionId: VERSION_ID }]);
  });

  // Story: A built-in whose awareness switch the human changed keeps that choice across an upgrade; untouched ones still update.
  // Asked: 2026-12-28 · Source: Coding Manager brief "built-in drift" (reset-fix follow-ups, PR #4745)
  // Catches: a legacy sha256: hash (which ignores agent_awareness) letting the refresh overwrite a human's awareness choice.
  describe('legacy sha256: rows and agent_awareness', () => {
    const lead = (prompt: string) => spec({ slug: 'coding-manager', name: 'Coding Manager', prompt });
    const worker = (prompt: string, agentAwareness: boolean) => spec({ slug: 'builder', name: 'Builder', prompt, agentAwareness });

    it('keeps a default-on lead the human switched off', async() => {
      await installLegacy(lead(stale().prompt));
      fake.table.write('coding-manager', { agent_awareness: false });

      const summary = await seedBuiltinAgents([lead(spec().prompt)], policy);

      expect(summary.refreshed).toBe(0);
      expect(fake.table.stored('coding-manager')!.prompt_content).toBe(stale().prompt);
      expect(fake.table.stored('coding-manager')!.agent_awareness).toBe(false);
    });

    it('keeps a default-off worker the human switched on', async() => {
      await installLegacy(worker(stale().prompt, false));
      fake.table.write('builder', { agent_awareness: true });

      const summary = await seedBuiltinAgents([worker(spec().prompt, false)], policy);

      expect(summary.refreshed).toBe(0);
      expect(fake.table.stored('builder')!.prompt_content).toBe(stale().prompt);
      expect(fake.table.stored('builder')!.agent_awareness).toBe(true);
    });

    it('still refreshes an untouched row that equals the bundle', async() => {
      await installLegacy(lead(stale().prompt));

      const summary = await seedBuiltinAgents([lead(spec().prompt)], policy);

      expect(summary.errors).toEqual([]);
      expect(summary.refreshed).toBe(1);
      expect(fake.table.stored('coding-manager')!.prompt_content).toBe(spec().prompt);
    });

    it('still refreshes an untouched row still on the 0172 default when the bundle changed it', async() => {
      await installLegacy(worker(stale().prompt, false));

      const summary = await seedBuiltinAgents([worker(spec().prompt, true)], policy);

      expect(summary.errors).toEqual([]);
      expect(summary.refreshed).toBe(1);
      expect(fake.table.stored('builder')!.prompt_content).toBe(spec().prompt);
      expect(fake.table.stored('builder')!.agent_awareness).toBe(true);
    });
  });

  it('ships no built-in whose rendered text mentions /mnt/worktrees', () => {
    for (const bundled of getBuiltinAgentSpecs()) {
      expect(JSON.stringify(renderBuiltinAgent(bundled, '/home/user', GIT)), bundled.slug).not.toContain('/mnt/worktrees');
    }
  });
});

describe('Files link provenance', () => {
  it('classifies ledger-export, files-published and pre-ledger-export links', async() => {
    fake.ledger.push({ package_key: 'agents/a', anchor_file_id: FILE_ID, anchor_version_id: VERSION_ID, completed_at: new Date() });
    expect(await repo.classifyFilesLink('a', FILE_ID, VERSION_ID)).toEqual({ kind: 'ledger-export' });
    expect(await repo.classifyFilesLink('a', FILE_ID, '44444444-4444-4444-8444-444444444444')).toEqual({ kind: 'files-published' });

    fake.initialExportCompletedAt = new Date();
    expect(await repo.classifyFilesLink('b', FILE_ID, VERSION_ID)).toEqual({ kind: 'pre-ledger-export' });
    fake.initialExportCompletedAt = null;
    expect(await repo.classifyFilesLink('b', FILE_ID, VERSION_ID)).toEqual({ kind: 'files-published' });
  });

  it('treats missing Files tables (42P01) as files-published', async() => {
    fake.missingTables = true;
    expect(await repo.classifyFilesLink('a', FILE_ID, VERSION_ID)).toEqual({ kind: 'files-published' });
  });

  it('skips non-UUID ids and writes alias package keys for a renamed slug', async() => {
    await repo.recordSupersededExport('quick-fixer', 'not-a-uuid', VERSION_ID);
    expect(fake.inserted).toEqual([]);

    await repo.recordSupersededExport('quick-fixer', FILE_ID, VERSION_ID);
    expect(fake.inserted.map(row => row.packageKey).sort()).toEqual(['agents/codex-luna-worker', 'agents/quick-fixer']);
    expect(fake.insertStatements).toBe(1);
  });
});

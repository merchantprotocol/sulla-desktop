// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../Support/TestHomeEnv';

const f = vi.hoisted(() => ({
  settings: {} as any,
  available: [] as any[],
  catalogs: {} as Record<string, any[]>,
  jobs: new Map<string, any>(),
}));

const serviceFor = (candidate: { provider: string; model: string; effort?: string }) => ({
  getModel: () => candidate.model,
  getProviderId: () => candidate.provider,
  getProviderName: () => candidate.provider,
  getEffort: () => candidate.effort,
  chat: async() => ({ content: candidate.model }),
});

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: {
  ready: true,
  get: async(key: string, fallback: unknown) => key === 'modelRouting' ? structuredClone(f.settings) : fallback,
  set: async(key: string, value: unknown) => { if (key === 'modelRouting') f.settings = structuredClone(value) },
} }));
vi.mock('../../../languagemodels/ModelCompatibilityService', () => ({
  ModelCompatibilityService: class { async assertClient() {} },
  ProviderClientStatus: class {},
}));
vi.mock('../../../services/AgentDefinitionService', () => ({ agentDefinitionService: {
  findBySlug: async(slug: string) => ({ id: slug, slug, enabled: true, status: 'production', model_choice: { mode: 'class', class: 'frontier' } }),
} }));
vi.mock('../../../nodes/ThreadStateStore', () => ({ saveThreadState: async() => {} }));
vi.mock('../../../app/Providers/AgentJobServiceProvider', () => ({ agentJobProvider: {
  states: {
    mutateJob: async(jobId: string, mutate: (job: any) => any) => {
      const current = f.jobs.get(jobId);
      if (!current) return undefined;
      const next = mutate(structuredClone(current));
      if (!next) return undefined;
      f.jobs.set(jobId, structuredClone(next));
      return next;
    },
  },
} }));
vi.mock('../../../languagemodels', () => ({
  PROVIDER_FACTORIES: { codex: {}, 'claude-code': {} },
  getServiceByProvider: async(provider: string, model: string, effort?: string) => serviceFor({ provider, model, effort }),
  getPrimaryService: async() => serviceFor({ provider: 'claude-code', model: 'claude-current' }),
  getSubconsciousService: async() => serviceFor({ provider: 'claude-code', model: 'claude-current' }),
  modelDispatchService: {
    resolve: async(target: 'agents' | 'subconscious', choice: any) => {
      const { modelRouter } = await import('../../../languagemodels/modelRouter');
      const candidates = await modelRouter.resolve(target, choice);
      const candidate = candidates[0];
      return candidate ? { candidates, service: serviceFor(candidate) } : null;
    },
  },
}));

import { BaseNode } from '../../../nodes/BaseNode';
import { ModelRouter, modelRouter, recommendedState } from '../../../languagemodels/modelRouter';
import { ParkedAgentRehydrator } from '../../../services/ParkedAgentRehydrator';
import type { BaseThreadState } from '../../../nodes/Graph';

class Probe extends BaseNode {
  constructor() { super('test', 'test') }
  async execute(state: BaseThreadState) { return { state, decision: { type: 'end' as const } } as any }
  resolve(state: BaseThreadState) { return this.resolveLoopProvider(state) }
}

afterEach(() => vi.restoreAllMocks());

const inherited = { provider: 'codex', model: 'codex-old' };
const current = { provider: 'claude-code', model: 'claude-current' };

describe('parked inherited model fallback', () => {
  it('falls back from disconnected or blocked inherited models and persists the actual route', async() => {
    // risk: a parked agent either runs an owner-blocked model or loses its task/model decision on recovery.
    f.jobs.clear();
    const recommended = recommendedState(['codex', 'claude-code']);
    const provider = new ModelRouter(() => ({
      getAvailableProviders: async() => f.available,
      getModelsForProvider: async(id: string) => f.catalogs[id] ?? [],
    }));
    vi.spyOn(modelRouter, 'getEditableState').mockImplementation(() => provider.getEditableState());
    vi.spyOn(modelRouter, 'checkInheritedResume').mockImplementation(candidate => provider.checkInheritedResume(candidate));
    vi.spyOn(modelRouter, 'resolve').mockImplementation((target, choice, preview) => provider.resolve(target, choice, preview));

    for (const scenario of ['blocked', 'disconnected', 'removed-model', 'removed-effort', 'empty-effort-catalog'] as const) {
      const candidate = (scenario === 'removed-effort' || scenario === 'empty-effort-catalog') ? { ...inherited, effort: 'high' } : inherited;
      f.available = scenario === 'blocked'
        ? [{ id: 'codex', connected: true }, { id: 'claude-code', connected: true }]
        : scenario === 'disconnected' ? [{ id: 'claude-code', connected: true }]
          : [{ id: 'codex', connected: true }, { id: 'claude-code', connected: true }];
      f.catalogs = {
        codex: scenario === 'removed-model' ? [{ id: 'codex-replacement' }]
          : scenario === 'removed-effort' ? [{ id: inherited.model, efforts: [{ id: 'low' }] }]
            : scenario === 'empty-effort-catalog' ? [{ id: inherited.model, efforts: [] }]
            : [{ id: inherited.model }],
        'claude-code': [{ id: current.model }],
      };
      f.settings = {
        ...recommended,
        agentsList: [{ provider: 'claude-code', class: 'frontier', enabled: true }],
        classes: { ...recommended.classes, frontier: [current] },
        neverUse: scenario === 'blocked' ? [{ ...inherited, effort: 'any' }] : [],
      };
      provider.invalidateLiveProviders();

      const jobId = `resume-${scenario}`;
      const threadId = `thread-${scenario}`;
      const job = {
        jobId, status: 'parked', createdAt: 1, finishedAt: null, taskCount: 1, results: [],
        tasks: [{ agentId: 'tester', threadId, generation: 1, status: 'parked', inheritedModel: candidate,
          modelDecision: { requested: null, ran: candidate, step: 'category' } }],
      };
      f.jobs.set(jobId, job);
      const rehydrator = new ParkedAgentRehydrator(
        { findByTaskThread: async() => structuredClone(f.jobs.get(jobId)) },
        { findBySlug: async() => ({ enabled: true, status: 'production', model_choice: { mode: 'class', class: 'frontier' } }) },
        vi.fn(), vi.fn(),
      );
      const identity = await rehydrator.resolve(threadId);
      const state = { messages: [], metadata: { threadId, agentId: 'tester' } } as any as BaseThreadState;
      rehydrator.apply(state, identity!);

      const resolved = await new Probe().resolve(state);
      expect(resolved.getModel()).toBe(current.model);
      expect((f.jobs.get(jobId).tasks[0] as any).modelDecision).toMatchObject({
        step: 'category', ran: current,
        reason: expect.stringMatching(/inherited model/i),
      });
      expect((f.jobs.get(jobId).tasks[0] as any).inheritedModel).toEqual(current);
    }
  });

  it('keeps inherited routes when catalog or effort metadata is empty rather than authoritative', async() => {
    // risk: a catalog outage or incomplete metadata needlessly reroutes a resumed job.
    f.jobs.clear();
    const provider = new ModelRouter(() => ({
      getAvailableProviders: async() => [{ id: 'codex', connected: true }],
      getModelsForProvider: async() => f.catalogs.codex ?? [],
    }));
    vi.spyOn(modelRouter, 'getEditableState').mockImplementation(() => provider.getEditableState());
    vi.spyOn(modelRouter, 'checkInheritedResume').mockImplementation(candidate => provider.checkInheritedResume(candidate));
    const recommended = recommendedState(['codex', 'claude-code']);
    f.settings = { ...recommended };

    for (const catalog of [
      [],
      [{ id: inherited.model }],
      [{ id: 'stale-model', unverified: true }],
      [{ id: 'stale-model', source: 'shared-model-catalog', catalog: { state: 'stale' } }],
      [{ id: inherited.model, efforts: [], source: 'shared-model-catalog', catalog: { state: 'stale' } }],
    ]) {
      f.catalogs = { codex: catalog };
      provider.invalidateLiveProviders();
      await expect(provider.checkInheritedResume({ ...inherited, effort: 'high' })).resolves.toEqual({ ...inherited, effort: 'high' });
    }
  });
});

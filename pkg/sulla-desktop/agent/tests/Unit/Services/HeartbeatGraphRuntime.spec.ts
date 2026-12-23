// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkerCatalogUnavailable } from '../../../languagemodels/workerModelBindings';
import { AccountAuthorityUnavailable } from '../../../services/WorkerModelRoutingPolicy';

const fixture = vi.hoisted(() => {
  class HeartbeatWakeFixture {
    assigned = 'heartbeat';
    providerAvailable = true;
    rows = new Map<string, any>();
    bindings: Record<string, any> = {};
    defaultsFailure: unknown | null = null;
    loadCounts = new Map<string, number>();
    configFailures = new Set<string>();
    configReadCounts = new Map<string, number>();

    reset(): void {
      this.assigned = 'heartbeat';
      this.providerAvailable = true;
      this.rows.clear();
      this.bindings = {};
      this.defaultsFailure = null;
      this.loadCounts.clear();
      this.configFailures.clear();
      this.configReadCounts.clear();
      this.rows.set('heartbeat', this.row('heartbeat', 'LOCKED SAFETY BASE', { is_builtin: true }));
    }

    row(slug: string, prompt: string, extra: Record<string, any> = {}): any {
      return {
        id: `agent-${slug}`,
        slug,
        name: slug,
        description: '',
        enabled: true,
        status: 'production',
        is_builtin: false,
        source_kind: 'filesystem-import',
        config: {},
        prompt_files: { 'soul.md': prompt },
        prompt_content: prompt,
        skill_refs: [],
        allowed_tools: [],
        model_choice: { mode: 'class', class: 'standard' },
        run_location: 'container',
        use_case_file_id: `use-case-${slug}`,
        use_case_version_id: 'version-published',
        ...extra,
      };
    }

    bind(slug: string, provider = 'antigravity', model = 'gemini-4-neon'): void {
      this.bindings[slug] = {
        agentId: `agent-${slug}`,
        revision: 1,
        editToken: 'published-binding',
        candidates: [{ provider, model }],
        connections: { [provider]: 'synthetic-account' },
        filePublication: { fileId: `use-case-${slug}`, versionId: 'version-published', revision: 1 },
      };
    }
  }
  return new HeartbeatWakeFixture();
});

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../services/AgentDefinitionService', () => ({ agentDefinitionService: {
  findBySlug: vi.fn(async(slug: string) => {
    const count = (fixture.loadCounts.get(slug) ?? 0) + 1;
    fixture.loadCounts.set(slug, count);
    const raw = fixture.rows.get(slug);
    if (!raw) return null;
    const { rowToDefinition } = await import('../../../database/models/AgentDefinitionModel');
    const definition = rowToDefinition(raw);
    if (fixture.configFailures.has(slug)) {
      Object.defineProperty(definition, 'config', { get: () => {
        fixture.configReadCounts.set(slug, (fixture.configReadCounts.get(slug) ?? 0) + 1);
        throw new Error('synthetic config load outage');
      } });
    }
    return definition;
  }),
  list: vi.fn(async() => {
    const { rowToDefinition } = await import('../../../database/models/AgentDefinitionModel');
    return [...fixture.rows.values()].map(rowToDefinition);
  }),
} }));
vi.mock('../../../languagemodels/modelDefaults', () => ({
  HEARTBEAT_AGENT_ID: 'heartbeat',
  getModelDefaults: vi.fn(async() => {
    if (fixture.defaultsFailure) throw fixture.defaultsFailure;
    return ({
    chat: { kind: 'agent', agentId: 'sulla' },
    heartbeat: { agentId: fixture.assigned, modelChoice: { mode: 'pin', provider: 'codex', model: 'gpt-6.2-sol' } },
    });
  }),
}));
vi.mock('../../../languagemodels/modelRouter', () => ({ modelRouter: {
  getEditableState: vi.fn(async() => ({ workerBindings: fixture.bindings, neverUse: [] })),
  providerInfo: vi.fn(async() => [{
    id: 'antigravity', name: 'Google Antigravity', connected: true, status: 'connected',
    models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
  }]),
  workerLaunchCandidates: vi.fn(async(candidates: any[]) => candidates),
} }));
vi.mock('../../../tools/models/shared', () => ({
  getCliStatus: vi.fn(async() => fixture.providerAvailable
    ? { installed: true, authenticated: true, unavailable: false }
    : { installed: true, authenticated: false, unavailable: false }),
}));
vi.mock('../../../languagemodels/antigravityProfile', () => ({ antigravityProfileAccountId: vi.fn(async() => 'synthetic-account') }));
vi.mock('../../../languagemodels', () => ({
  PROVIDER_FACTORIES: { codex: vi.fn(), antigravity: vi.fn() },
  getCurrentModel: vi.fn(async() => 'gpt-6.2-sol'),
  modelRouteService: { resolve: vi.fn(async(_target: string, choice: any) => ({
    candidates: [{ provider: choice?.provider ?? 'codex', model: choice?.model ?? 'gpt-6.2-sol' }],
    service: { getProviderName: () => choice?.provider ?? 'codex', getModel: () => choice?.model ?? 'gpt-6.2-sol' },
  })) },
  getPrimaryService: vi.fn(), getSubconsciousService: vi.fn(),
}));
vi.mock('../../../tools/registry', () => ({ toolRegistry: {
  getSlimPrimaryLLMTools: vi.fn(async() => [{ function: { name: 'search' } }, { function: { name: 'ask_user_question' } }]),
  getToolNamesForCategory: vi.fn(() => ['report_progress']),
  getToolNames: vi.fn(() => ['search', 'report_progress']),
  convertToolToLLM: vi.fn(async(name: string) => ({ function: { name } })),
} }));
vi.mock('../../../tools/manifests', () => ({}));
vi.mock('@pkg/agent/database/registry/SkillsRegistry', () => ({ skillsRegistry: { getSkillSummaries: async() => [], getSkill: async() => null } }));
vi.mock('@pkg/agent/files/containerClient', () => ({ filesContainerJson: async() => [] }));
vi.mock('@pkg/agent/services/ExtensionService', () => ({ getExtensionService: () => ({ initialize: async() => undefined, fetchInstalledExtensions: async() => [] }) }));
vi.mock('@pkg/agent/services/IntegrationService', () => ({ getIntegrationService: () => ({ initialize: async() => undefined, getConnectionStatus: async() => ({ connected: false }), onValueChange: () => undefined }) }));

async function buildWake(): Promise<any> {
  const { GraphRegistry } = await import('../../../services/GraphRegistry');
  const { state } = await GraphRegistry.getOrCreateOverlordGraph('heartbeat', 'wake');
  return state;
}

async function buildWakeThroughRetry(): Promise<any> {
  vi.useFakeTimers();
  try {
    const wake = buildWake();
    await vi.advanceTimersByTimeAsync(3_000);
    return await wake;
  } finally {
    vi.useRealTimers();
  }
}

const heartbeatDefault = { mode: 'pin', provider: 'codex', model: 'gpt-6.2-sol' };
const neon = { provider: 'antigravity', model: 'gemini-4-neon' };

describe('Heartbeat real scheduler wake model routing', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    fixture.reset();
  });

  // Story: A published Use Cases Heartbeat agent runs a wake on its saved AI Team model instead of the Heartbeat default.
  // Asked: 2026-12-23 · Source: Epic A real-wake-path correction brief, acceptance 1 and Opus M2
  // Catches: stored rows normalizing their raw pin away while a fake resolver test still reports that Gemini Neon won.
  it('runs the published heartbeat Use Case through its real worker binding', async() => {
    fixture.bind('heartbeat');
    const state = await buildWake();

    expect(state.metadata.workerModelRoute).toMatchObject({ slug: 'heartbeat', agentId: 'agent-heartbeat', candidates: [neon] });
    expect(state.metadata.heartbeatRun).toMatchObject({
      assignedAgentId: 'heartbeat', ranAsAgentId: 'heartbeat', modelChoiceSource: 'agent', fellBack: false,
      resolvedProvider: 'antigravity', resolvedModel: 'gemini-4-neon', modelChoice: { mode: 'pin', ...neon },
    });
    expect(state.metadata.modelChoice).toBeUndefined();
  });

  // Story: With no custom Heartbeat model, a scheduler wake uses the Heartbeat default.
  // Asked: 2026-12-23 · Source: Epic A 5:51 rule, case A
  // Catches: a model-less shipped Heartbeat inheriting a stale chat or normalized class choice.
  it('uses the Heartbeat default when no custom model is assigned', async() => {
    const state = await buildWake();
    expect(state.metadata.workerModelRoute).toBeUndefined();
    expect(state.metadata.modelChoice).toEqual(heartbeatDefault);
    expect(state.metadata.heartbeatRun).toMatchObject({ ranAsAgentId: 'heartbeat', modelChoiceSource: 'heartbeat_default', fellBack: false, resolvedProvider: 'codex', resolvedModel: 'gpt-6.2-sol' });
  });

  // Story: A custom assigned agent's saved AI Team model wins over the Heartbeat default on a scheduler wake.
  // Asked: 2026-12-23 · Source: Epic A 5:51 rule, case B
  // Catches: GraphRegistry ignoring workerBindings and overwriting the assigned agent with the default.
  it('lets an assigned custom agent worker binding win', async() => {
    fixture.assigned = 'custom';
    fixture.rows.set('custom', fixture.row('custom', 'CUSTOM OPERATOR\n\nLOCKED SAFETY BASE'));
    fixture.bind('custom');
    const state = await buildWake();

    expect(state.metadata.agent.prompt).toBe('CUSTOM OPERATOR\n\nLOCKED SAFETY BASE');
    expect(state.metadata.workerModelRoute).toMatchObject({ slug: 'custom', candidates: [neon] });
    expect(state.metadata.modelChoice).toBeUndefined();
    expect(state.metadata.heartbeatRun).toMatchObject({ assignedAgentId: 'custom', ranAsAgentId: 'custom', modelChoiceSource: 'agent', fellBack: false, resolvedProvider: 'antigravity', resolvedModel: 'gemini-4-neon' });
  });

  // Story: A custom assigned agent without its own model keeps its persona and receives the Heartbeat default.
  // Asked: 2026-12-23 · Source: Epic A 5:51 rule, case C
  // Catches: treating a stored row normalized to class standard as an agent-owned model.
  it('applies the Heartbeat default to a model-less assigned custom agent', async() => {
    fixture.assigned = 'custom';
    fixture.rows.set('custom', fixture.row('custom', 'CUSTOM OPERATOR'));
    const state = await buildWake();

    expect(state.metadata.agent.prompt).toBe('CUSTOM OPERATOR');
    expect(state.metadata.workerModelRoute).toBeUndefined();
    expect(state.metadata.modelChoice).toEqual(heartbeatDefault);
    expect(state.metadata.heartbeatRun).toMatchObject({ assignedAgentId: 'custom', ranAsAgentId: 'custom', modelChoiceSource: 'heartbeat_default', fellBack: false, resolvedProvider: 'codex', resolvedModel: 'gpt-6.2-sol' });
  });

  // Story: If an assigned Gemini Neon subscription is unavailable, the wake falls back to shipped Heartbeat and its default with explicit provenance.
  // Asked: 2026-12-23 · Source: Epic A real-wake-path correction brief, acceptance 4
  // Catches: aborting the wake, retaining the dead route, or silently substituting a model.
  it('falls back after the real assigned worker route cannot resolve', async() => {
    fixture.assigned = 'custom';
    fixture.providerAvailable = false;
    fixture.rows.set('custom', fixture.row('custom', 'CUSTOM OPERATOR'));
    fixture.bind('custom');
    const state = await buildWake();

    expect(state.metadata.agentId).toBe('heartbeat');
    expect(state.metadata.agent.prompt).toBe('LOCKED SAFETY BASE');
    expect(state.metadata.workerModelRoute).toBeUndefined();
    expect(state.metadata.modelChoice).toEqual(heartbeatDefault);
    expect(state.metadata.heartbeatRun).toMatchObject({
      assignedAgentId: 'custom', ranAsAgentId: 'heartbeat', modelChoiceSource: 'heartbeat_default', fellBack: true,
      fallbackReason: expect.stringContaining('assigned_agent_model_unavailable'), resolvedProvider: 'codex', resolvedModel: 'gpt-6.2-sol',
    });
  });

  // Story: A brief provider-catalog outage retries the exact assigned route once instead of silently changing models.
  // Asked: 2026-12-23 · Source: Epic A A-7 route-hardening brief, story 1
  // Catches: the first transient catalog error installing the Heartbeat default or deferring a route that recovered.
  it('keeps the assigned Gemini Neon route when transient preflight recovers', async() => {
    fixture.bind('heartbeat');
    const { workerModelRouting } = await import('../../../services/WorkerModelRouting');
    vi.spyOn(workerModelRouting, 'resolveRoute')
      .mockRejectedValueOnce(new WorkerCatalogUnavailable('synthetic catalog outage'))
      .mockResolvedValueOnce([neon]);

    const state = await buildWakeThroughRetry();

    expect(state.metadata.workerModelRoute).toMatchObject({ slug: 'heartbeat', candidates: [neon] });
    expect(state.metadata.heartbeatRun).toMatchObject({ fellBack: false, resolvedProvider: 'antigravity', resolvedModel: 'gemini-4-neon' });
    expect(state.metadata.heartbeatRun.deferred).toBeUndefined();
  });

  // Story: A pinned Heartbeat wake waits when its catalog or account authority is temporarily unreachable, and never calls another model.
  // Asked: 2026-12-23 · Source: Epic A A-7 route-hardening brief, story 2
  // Catches: a persistent transient outage silently running the shipped fallback model.
  it.each([
    ['catalog', () => new WorkerCatalogUnavailable('synthetic catalog outage')],
    ['account authority', () => new AccountAuthorityUnavailable('synthetic account outage')],
  ])('defers without an LLM call when %s remains unavailable', async(_label, failure) => {
    fixture.bind('heartbeat');
    const { workerModelRouting } = await import('../../../services/WorkerModelRouting');
    vi.spyOn(workerModelRouting, 'resolveRoute').mockRejectedValueOnce(failure()).mockRejectedValueOnce(failure());
    const state = await buildWakeThroughRetry();

    expect(state.metadata.workerModelRoute).toMatchObject({ slug: 'heartbeat', candidates: [neon] });
    expect(state.metadata.heartbeatRun).toMatchObject({ deferred: true, fellBack: false });
    expect(state.metadata.heartbeatRun.fallbackReason).toMatch(/^assigned_agent_model_temporarily_unavailable/);

    const { HeartbeatNode } = await import('../../../nodes/HeartbeatNode');
    const node = new HeartbeatNode();
    const llm = vi.spyOn(node as any, 'executeHeartbeat');
    const result = await node.execute(state);
    expect(result.decision).toEqual({ type: 'end' });
    expect(state.metadata.stopReason).toBe('heartbeat_wake_deferred');
    expect(llm).not.toHaveBeenCalled();
  });

  // Story: A Heartbeat AI Team binding awaiting publication cannot be bypassed by any fallback model.
  // Asked: 2026-12-23 · Source: Epic A A-7 route-hardening brief, story 3
  // Catches: pending publication running stale Gemini credentials or the Heartbeat default.
  it('defers a pending-publication worker binding through the graph end', async() => {
    fixture.bind('heartbeat');
    fixture.bindings.heartbeat.pendingPublication = { fileId: 'use-case-heartbeat', versionId: 'version-next' };
    const state = await buildWake();

    expect(state.metadata.workerModelRoute).toBeUndefined();
    expect(state.metadata.modelChoice).toBeUndefined();
    expect(state.metadata.heartbeatRun).toMatchObject({ deferred: true, fellBack: false, fallbackReason: 'assigned_agent_model_pending_publication' });
    const { HeartbeatNode } = await import('../../../nodes/HeartbeatNode');
    const node = new HeartbeatNode();
    const llm = vi.spyOn(node as any, 'executeHeartbeat');
    await node.execute(state);
    expect(state.metadata.stopReason).toBe('heartbeat_wake_deferred');
    expect(llm).not.toHaveBeenCalled();
  });

  // Story: A settings outage uses safe list routing only when Heartbeat has no model of its own.
  // Asked: 2026-12-23 · Source: Epic A A-7 route-hardening brief, story 4
  // Catches: settings failure killing the wake or overriding the agent's published worker route.
  it('survives unavailable defaults while preserving an owned worker route', async() => {
    fixture.defaultsFailure = new Error('synthetic settings outage');
    const shipped = await buildWake();
    expect(shipped.metadata.modelChoice).toEqual({ mode: 'list' });
    expect(shipped.metadata.heartbeatRun.fallbackReason).toContain('heartbeat_default_unavailable');

    fixture.bind('heartbeat');
    const owned = await buildWake();
    expect(owned.metadata.workerModelRoute).toMatchObject({ candidates: [neon] });
    expect(owned.metadata.modelChoice).toBeUndefined();
    expect(owned.metadata.heartbeatRun).toMatchObject({ modelChoiceSource: 'agent', resolvedProvider: 'antigravity', resolvedModel: 'gemini-4-neon' });
  });

  // Story: A failed load of the assigned heartbeat slug falls back once without duplicating provenance or I/O.
  // Asked: 2026-12-23 · Source: Epic A A-7 route-hardening brief, story 5
  // Catches: loading heartbeat twice and appending the same fallback reason twice.
  it('does not reload the same heartbeat slug when its assigned load fails', async() => {
    fixture.configFailures.add('heartbeat');
    const state = await buildWake();
    expect(fixture.configReadCounts.get('heartbeat')).toBe(1);
    expect(state.metadata.heartbeatRun.fallbackReason).toBe('assigned_agent_unavailable');
  });

  // Story: Files-published Heartbeat prompt files remain owner content, while untouched shipped legacy files stay excluded.
  // Asked: 2026-12-23 · Source: Epic A A-7 route-hardening brief, story 6
  // Catches: dropping an owner's playbook.md merely because the published slug is heartbeat.
  it('keeps published heartbeat playbook content in both graph and BaseNode loaders', async() => {
    fixture.rows.set('heartbeat', fixture.row('heartbeat', 'OWNER SOUL', {
      is_builtin: true,
      prompt_files: { 'soul.md': 'OWNER SOUL', 'playbook.md': 'OWNER PLAYBOOK' },
      use_case_file_id: 'file-owner', use_case_version_id: 'version-owner',
    }));
    const state = await buildWake();
    expect(state.metadata.agent.prompt).toContain('OWNER PLAYBOOK');
    const { loadAgentPromptData } = await import('../../../nodes/BaseNode');
    const { rowToDefinition } = await import('../../../database/models/AgentDefinitionModel');
    const publishedPrompt = await loadAgentPromptData('heartbeat', undefined, Promise.resolve(rowToDefinition(fixture.rows.get('heartbeat'))));
    expect(publishedPrompt?.genericPrompt).toContain('OWNER PLAYBOOK');

    const raw = fixture.row('heartbeat', 'SHIPPED SOUL', {
      is_builtin: true,
      prompt_files: { 'soul.md': 'SHIPPED SOUL', 'playbook.md': 'LEGACY PLAYBOOK', 'heartbeat.md': 'LEGACY HEARTBEAT' },
      use_case_file_id: null, use_case_version_id: null,
    });
    const { BuiltinAgentHasher } = await import('../../../builtinAgents');
    raw.builtin_hash = BuiltinAgentHasher.hashManagedContent(rowToDefinition(raw));
    fixture.rows.set('heartbeat', raw);
    const shippedState = await buildWake();
    expect(shippedState.metadata.agent.prompt).toBe('SHIPPED SOUL');
    const shippedPrompt = await loadAgentPromptData('heartbeat', undefined, Promise.resolve(rowToDefinition(raw)));
    expect(shippedPrompt?.genericPrompt).toBe('SHIPPED SOUL');
    expect(shippedPrompt?.genericPrompt).not.toContain('LEGACY PLAYBOOK');
    expect(shippedPrompt?.genericPrompt).not.toContain('LEGACY HEARTBEAT');
  });
});

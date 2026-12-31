// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkerCatalogUnavailable } from '../../../languagemodels/workerModelBindings';
import { SullaSettingsModel } from '../../../database/models/SullaSettingsModel';
import { AccountAuthorityUnavailable } from '../../../services/WorkerModelRoutingPolicy';
import { workerModelRouting } from '../../../services/WorkerModelRouting';

const fixture = vi.hoisted(() => {
  class HeartbeatWakeFixture {
    assigned = 'heartbeat';
    providerAvailable = true;
    defaultChoice: any = { mode: 'list' };
    settings: Record<string, unknown> = {};
    rows = new Map<string, any>();
    bindings: Record<string, any> = {};
    defaultsFailure: unknown | null = null;
    loadCounts = new Map<string, number>();
    configFailures = new Set<string>();
    configReadCounts = new Map<string, number>();

    reset(): void {
      this.assigned = 'heartbeat';
      this.providerAvailable = true;
      this.defaultChoice = { mode: 'list' };
      this.settings = {};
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

    bind(slug: string, provider = 'provider-alpha', model = 'model-alpha-1'): void {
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
  legacyHeartbeatDefault: (provider: string, model: string) => (model ? { kind: 'model', choice: { mode: 'pin', provider, model } } : null),
  getModelDefaults: vi.fn(async() => {
    if (fixture.defaultsFailure) throw fixture.defaultsFailure;
    // getModelDefaults returns the migrated ModelDefaultChoice shape (Heartbeat A3 #4499).
    return ({
    chat: { kind: 'agent', agentId: 'sulla' },
    heartbeat: { kind: 'agent', agentId: fixture.assigned, modelChoice: fixture.defaultChoice },
    });
  }),
}));
vi.mock('../../../languagemodels/modelRouter', () => ({ modelRouter: {
  getEditableState: vi.fn(async() => ({ workerBindings: fixture.bindings, neverUse: [] })),
  providerInfo: vi.fn(async() => [{
    id: 'provider-alpha', name: 'Fixture Provider Alpha', connected: true, status: 'connected',
    models: [{ id: 'model-alpha-1', label: 'Fixture Model Alpha' }],
  }]),
  workerLaunchCandidates: vi.fn(async(candidates: any[]) => candidates),
} }));
// Worker routes only run on subscription providers; let the synthetic fixture providers stand in for them.
vi.mock('@pkg/shared/providerAccess', async(importOriginal) => {
  const actual = await importOriginal<typeof import('@pkg/shared/providerAccess')>();
  return {
    ...actual,
    supportsWorkerSubscription: (provider: string, method?: Parameters<typeof actual.supportsWorkerSubscription>[1]) =>
      ['provider-alpha', 'provider-beta'].includes(provider) || actual.supportsWorkerSubscription(provider, method),
  };
});
vi.mock('../../../tools/models/shared', () => ({
  getCliStatus: vi.fn(async() => fixture.providerAvailable
    ? { installed: true, authenticated: true, unavailable: false }
    : { installed: true, authenticated: false, unavailable: false }),
}));
vi.mock('../../../languagemodels/antigravityProfile', () => ({ antigravityProfileAccountId: vi.fn(async() => 'synthetic-account') }));
vi.mock('../../../languagemodels', () => ({
  PROVIDER_FACTORIES: { 'provider-alpha': vi.fn(), 'provider-beta': vi.fn() },
  getCurrentModel: vi.fn(async() => 'model-beta-1'),
  modelRouteService: { resolve: vi.fn(async(_target: string, choice: any) => ({
    candidates: [{ provider: choice?.provider ?? 'provider-beta', model: choice?.model ?? 'model-beta-1' }],
    service: { getProviderName: () => choice?.provider ?? 'provider-beta', getModel: () => choice?.model ?? 'model-beta-1' },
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

const heartbeatDefault = { mode: 'list' };
const neon = { provider: 'provider-alpha', model: 'model-alpha-1' };

describe('Heartbeat real scheduler wake model routing', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    fixture.reset();
    vi.spyOn(SullaSettingsModel, 'get').mockImplementation(async(key: string, fallback?: unknown) => (fixture.settings[key] ?? fallback) as any);
    vi.spyOn(workerModelRouting, 'subscriptionConnections').mockImplementation(async(candidates) =>
      Object.fromEntries(candidates.map(({ provider }) => [provider, 'synthetic-account'])),
    );
  });

  // Story: A published Use Cases Heartbeat agent runs a wake on its saved AI Team model instead of the Heartbeat default.
  // Asked: 2026-12-23 · Source: Epic A real-wake-path correction brief, acceptance 1 and Opus M2
  // Catches: stored rows normalizing their raw pin away while a fake resolver test still reports that the assigned fixture model won.
  it('runs the published heartbeat Use Case through its real worker binding', async() => {
    fixture.bind('heartbeat');
    const state = await buildWake();

    expect(state.metadata.workerModelRoute).toMatchObject({ slug: 'heartbeat', agentId: 'agent-heartbeat', candidates: [neon] });
    expect(state.metadata.heartbeatRun).toMatchObject({
      assignedAgentId: 'heartbeat', ranAsAgentId: 'heartbeat', modelChoiceSource: 'agent', fellBack: false,
      resolvedProvider: 'provider-alpha', resolvedModel: 'model-alpha-1', modelChoice: { mode: 'pin', ...neon },
    });
    expect(state.metadata.modelChoice).toBeUndefined();
  });

  // Story: The model the human picked for Heartbeat in Preferences runs the wake, over the agent definition's own model
  // Asked: 2026-12-30 · Source: heartbeat-pacer-removal brief, live criterion 9 (human set Heartbeat's model)
  // Catches: the agent definition's model_choice silently beating the Preferences pin, or the audit not saying it came from settings
  it('runs the human Preferences pin over the agent own model', async() => {
    fixture.bind('heartbeat');
    fixture.settings = { heartbeatProvider: 'provider-beta', heartbeatModelId: 'model-beta-legacy' };
    const legacy = await buildWake();
    expect(legacy.metadata.heartbeatRun).toMatchObject({ modelChoiceSource: 'settings', modelChoice: { mode: 'pin', provider: 'provider-beta', model: 'model-beta-legacy' }, resolvedModel: 'model-beta-legacy' });
    expect(legacy.metadata.workerModelRoute).toBeUndefined();

    fixture.defaultChoice = { mode: 'pin', provider: 'provider-beta', model: 'model-beta-1' };
    const exact = await buildWake();
    expect(exact.metadata.heartbeatRun).toMatchObject({ modelChoiceSource: 'settings', modelChoice: fixture.defaultChoice, resolvedModel: 'model-beta-1' });
  });

  // Story: With no custom Heartbeat model, a scheduler wake uses the Heartbeat default.
  // Asked: 2026-12-23 · Source: Epic A 5:51 rule, case A
  // Catches: a model-less shipped Heartbeat inheriting a stale chat or normalized class choice.
  it('uses the Heartbeat default when no custom model is assigned', async() => {
    const state = await buildWake();
    expect(state.metadata.workerModelRoute).toBeUndefined();
    expect(state.metadata.modelChoice).toEqual(heartbeatDefault);
    expect(state.metadata.heartbeatRun).toMatchObject({ ranAsAgentId: 'heartbeat', modelChoiceSource: 'heartbeat_default', fellBack: false, resolvedProvider: 'provider-beta', resolvedModel: 'model-beta-1' });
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
    expect(state.metadata.heartbeatRun).toMatchObject({ assignedAgentId: 'custom', ranAsAgentId: 'custom', modelChoiceSource: 'agent', fellBack: false, resolvedProvider: 'provider-alpha', resolvedModel: 'model-alpha-1' });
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
    expect(state.metadata.heartbeatRun).toMatchObject({ assignedAgentId: 'custom', ranAsAgentId: 'custom', modelChoiceSource: 'heartbeat_default', fellBack: false, resolvedProvider: 'provider-beta', resolvedModel: 'model-beta-1' });
  });

  // Story: If an assigned agent's own model subscription no longer resolves, the wake is skipped and audited, never run on another model.
  // Asked: 2026-12-23 · Source: Epic A acceptance 4, as revised by Heartbeat A4 (#4573): explicit picks never switch agent or model
  // Catches: silently substituting the shipped Heartbeat agent or its default model for an unavailable pick.
  it('skips instead of substituting when the assigned worker route cannot resolve', async() => {
    fixture.assigned = 'custom';
    fixture.rows.set('custom', fixture.row('custom', 'CUSTOM OPERATOR'));
    fixture.bind('custom');
    vi.spyOn(workerModelRouting, 'resolveRoute').mockRejectedValue(
      new Error('No configured worker subscription still matches its approved account. Update this mapping in AI Models.'),
    );
    const state = await buildWake();

    expect(state.metadata.agentId).toBe('custom');
    expect(state.metadata.agent.prompt).toBe('CUSTOM OPERATOR');
    expect(state.metadata.modelChoice).toBeUndefined();
    expect(state.metadata.heartbeatRun).toMatchObject({
      assignedAgentId: 'custom', ranAsAgentId: 'custom', fellBack: false,
      skipReason: 'picked_model_unavailable:provider-alpha', resolvedProvider: null, resolvedModel: null,
    });
  });

  // Story: A brief provider-catalog outage retries the exact assigned route once instead of silently changing models.
  // Asked: 2026-12-23 · Source: Epic A A-7 route-hardening brief, story 1
  // Catches: the first transient catalog error installing the Heartbeat default or deferring a route that recovered.
  it('keeps the assigned fixture model route when transient preflight recovers', async() => {
    fixture.bind('heartbeat');
    const { workerModelRouting } = await import('../../../services/WorkerModelRouting');
    vi.spyOn(workerModelRouting, 'resolveRoute')
      .mockRejectedValueOnce(new WorkerCatalogUnavailable('synthetic catalog outage'))
      .mockResolvedValueOnce([neon]);

    const state = await buildWakeThroughRetry();

    expect(state.metadata.workerModelRoute).toMatchObject({ slug: 'heartbeat', candidates: [neon] });
    expect(state.metadata.heartbeatRun).toMatchObject({ fellBack: false, resolvedProvider: 'provider-alpha', resolvedModel: 'model-alpha-1' });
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
  // Catches: pending publication running stale fixture-provider credentials or the Heartbeat default.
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

  // Story: A settings outage skips the wake with an audited reason instead of guessing which agent or model was picked.
  // Asked: 2026-12-23 · Source: Epic A A-7 story 4, as revised by Heartbeat A3 (#4499) skip audit
  // Catches: a settings failure running a guessed model, or a published worker route bypassing the unknown pick.
  it('skips the wake when defaults are unavailable, with or without an owned worker route', async() => {
    fixture.defaultsFailure = new Error('synthetic settings outage');
    const shipped = await buildWake();
    expect(shipped.metadata.modelChoice).toBeUndefined();
    expect(shipped.metadata.heartbeatRun).toMatchObject({ skipReason: 'heartbeat_default_unavailable', resolvedProvider: null, resolvedModel: null });

    fixture.bind('heartbeat');
    const owned = await buildWake();
    expect(owned.metadata.workerModelRoute).toBeUndefined();
    expect(owned.metadata.modelChoice).toBeUndefined();
    expect(owned.metadata.heartbeatRun).toMatchObject({ skipReason: 'heartbeat_default_unavailable', resolvedProvider: null, resolvedModel: null });
  });

  // Story: A failed load of the assigned heartbeat slug falls back once without duplicating provenance or I/O.
  // Asked: 2026-12-23 · Source: Epic A A-7 route-hardening brief, story 5
  // Catches: loading heartbeat twice and appending the same fallback reason twice.
  it('does not reload the same heartbeat slug when its assigned load fails', async() => {
    fixture.configFailures.add('heartbeat');
    const state = await buildWake();
    expect(fixture.configReadCounts.get('heartbeat')).toBe(1);
    // Heartbeat A4 (#4573) names the picked agent in the reason.
    expect(state.metadata.heartbeatRun.fallbackReason).toBe('picked_agent_unavailable:heartbeat');
  });

  // Story: Files-published Heartbeat prompt files remain owner content.
  // Asked: 2026-12-23 · Source: Epic A A-7 route-hardening brief, story 6
  // Catches: dropping an owner's playbook.md merely because the published slug is heartbeat.
  it('keeps published heartbeat playbook content in the graph loader', async() => {
    fixture.rows.set('heartbeat', fixture.row('heartbeat', 'OWNER SOUL', {
      is_builtin: true,
      prompt_files: { 'soul.md': 'OWNER SOUL', 'playbook.md': 'OWNER PLAYBOOK' },
      use_case_file_id: 'file-owner', use_case_version_id: 'version-owner',
    }));
    const state = await buildWake();
    expect(state.metadata.agent.prompt).toContain('OWNER PLAYBOOK');
  });
});

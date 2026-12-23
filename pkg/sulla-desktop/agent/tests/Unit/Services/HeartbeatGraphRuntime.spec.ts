// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => {
  class HeartbeatWakeFixture {
    assigned = 'heartbeat';
    providerAvailable = true;
    rows = new Map<string, any>();
    bindings: Record<string, any> = {};

    reset(): void {
      this.assigned = 'heartbeat';
      this.providerAvailable = true;
      this.rows.clear();
      this.bindings = {};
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
    const raw = fixture.rows.get(slug);
    if (!raw) return null;
    const { rowToDefinition } = await import('../../../database/models/AgentDefinitionModel');
    return rowToDefinition(raw);
  }),
  list: vi.fn(async() => {
    const { rowToDefinition } = await import('../../../database/models/AgentDefinitionModel');
    return [...fixture.rows.values()].map(rowToDefinition);
  }),
} }));
vi.mock('../../../languagemodels/modelDefaults', () => ({
  HEARTBEAT_AGENT_ID: 'heartbeat',
  getModelDefaults: vi.fn(async() => ({
    chat: { kind: 'agent', agentId: 'sulla' },
    heartbeat: { agentId: fixture.assigned, modelChoice: { mode: 'pin', provider: 'codex', model: 'gpt-6.2-sol' } },
  })),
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

async function buildWake(): Promise<any> {
  const { GraphRegistry } = await import('../../../services/GraphRegistry');
  const { state } = await GraphRegistry.getOrCreateOverlordGraph('heartbeat', 'wake');
  return state;
}

const heartbeatDefault = { mode: 'pin', provider: 'codex', model: 'gpt-6.2-sol' };
const neon = { provider: 'antigravity', model: 'gemini-4-neon' };

describe('Heartbeat real scheduler wake model routing', () => {
  beforeEach(() => fixture.reset());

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
});

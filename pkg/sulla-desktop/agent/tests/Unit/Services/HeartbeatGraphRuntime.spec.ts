// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  assigned: 'heartbeat',
  unavailable: false,
  rows: new Map<string, any>(),
  resolve: vi.fn(async(_target: string, choice: any) => {
    if (f.unavailable && choice?.provider === 'antigravity') throw new Error('Provider antigravity is not connected for the selected account');
    return { candidates: [{ provider: choice?.provider ?? 'codex', model: choice?.model ?? 'gpt-6.2-sol' }], service: { getProviderName: () => choice?.provider ?? 'codex', getModel: () => choice?.model ?? 'gpt-6.2-sol' } };
  }),
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../services/AgentDefinitionService', () => ({ agentDefinitionService: {
  findBySlug: vi.fn(async(slug: string) => f.rows.get(slug) ?? null),
  list: vi.fn(async() => [...f.rows.values()]),
} }));
vi.mock('../../../languagemodels/modelDefaults', () => ({
  HEARTBEAT_AGENT_ID: 'heartbeat',
  getModelDefaults: vi.fn(async() => ({ chat: { kind: 'agent', agentId: 'sulla' }, heartbeat: { agentId: f.assigned, modelChoice: { mode: 'pin', provider: 'codex', model: 'gpt-6.2-sol' } } })),
}));
vi.mock('../../../languagemodels', () => ({
  PROVIDER_FACTORIES: { codex: vi.fn(), antigravity: vi.fn() },
  getCurrentModel: vi.fn(async() => 'gpt-6.2-sol'),
  modelRouteService: { resolve: f.resolve },
  getPrimaryService: vi.fn(), getSubconsciousService: vi.fn(),
}));
vi.mock('../../../tools/registry', () => ({ toolRegistry: {
  getSlimPrimaryLLMTools: vi.fn(async() => [{ function: { name: 'search' } }, { function: { name: 'ask_user_question' } }]),
  getToolNamesForCategory: vi.fn(() => ['report_progress']),
  getToolNames: vi.fn(() => ['search', 'report_progress']),
  convertToolToLLM: vi.fn(async(name: string) => ({ function: { name } })),
} }));
vi.mock('../../../tools/manifests', () => ({}));

const row = (slug: string, prompt: string, model_choice?: any) => ({
  slug, name: slug, enabled: true, status: 'active', is_builtin: slug === 'heartbeat',
  config: {}, prompt_files: { 'soul.md': prompt }, prompt_content: prompt,
  skill_refs: [], allowed_tools: [], model_choice, run_location: 'container',
});

describe('Heartbeat real graph runtime', () => {
  beforeEach(() => {
    f.assigned = 'heartbeat'; f.unavailable = false; f.resolve.mockClear(); f.rows.clear();
    f.rows.set('heartbeat', row('heartbeat', 'LOCKED SAFETY BASE'));
  });

  // Story: The real Heartbeat graph loads an assigned DB definition and gives its own model precedence over the Heartbeat default.
  // Asked: 2026-12-23 · Source: Jonathon binding precedence and Gemini Neon direction
  // Catches: GraphRegistry dropping definition.model_choice, replacing the custom prompt, or writing the default into metadata.
  it('loads the assigned prompt and Gemini Neon choice through GraphRegistry and TurnProviderResolver', async() => {
    f.assigned = 'custom';
    f.rows.set('custom', row('custom', 'CUSTOM OPERATOR\n\nLOCKED SAFETY BASE', { mode: 'pin', provider: 'antigravity', model: 'gemini-4-neon' }));
    const { GraphRegistry } = await import('../../../services/GraphRegistry');
    const { state } = await GraphRegistry.getOrCreateOverlordGraph('heartbeat', 'wake');
    expect(state.metadata.agent).toMatchObject({ prompt: 'CUSTOM OPERATOR\n\nLOCKED SAFETY BASE', modelChoice: { provider: 'antigravity', model: 'gemini-4-neon' } });
    expect((state.metadata as any).modelChoice).toBeUndefined();
    expect(f.resolve).toHaveBeenCalledWith('agents', { mode: 'pin', provider: 'antigravity', model: 'gemini-4-neon' });
    expect((state.metadata as any).heartbeatRun).toMatchObject({ assignedAgentId: 'custom', ranAsAgentId: 'custom', modelChoiceSource: 'agent', fellBack: false });
  });

  // Story: Provider loss on the real Heartbeat path falls back, while ordinary chat routing is not changed.
  // Asked: 2026-12-23 · Source: Jonathon binding provider-unavailable direction
  // Catches: a disconnected assigned pin aborting the wake or silently changing its provenance.
  it('falls back to shipped Heartbeat and its default after assigned-provider preflight fails', async() => {
    f.assigned = 'custom'; f.unavailable = true;
    f.rows.set('custom', row('custom', 'CUSTOM OPERATOR', { mode: 'pin', provider: 'antigravity', model: 'gemini-4-neon' }));
    const { GraphRegistry } = await import('../../../services/GraphRegistry');
    const { state } = await GraphRegistry.getOrCreateOverlordGraph('heartbeat', 'wake');
    expect(state.metadata).toMatchObject({ agentId: 'heartbeat', agent: { prompt: 'LOCKED SAFETY BASE' }, modelChoice: { provider: 'codex', model: 'gpt-6.2-sol' }, heartbeatRun: { assignedAgentId: 'custom', ranAsAgentId: 'heartbeat', fellBack: true, fallbackReason: expect.stringMatching(/^assigned_agent_model_unavailable:/), modelChoiceSource: 'heartbeat_default' } });
  });
});

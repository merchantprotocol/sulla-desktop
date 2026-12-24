// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { HeartbeatAgentResolver } from '../../../services/HeartbeatAgentResolver';

const pin = (provider: string, model: string) => ({ mode: 'pin' as const, provider, model });
const config = (prompt: string, modelChoice?: any, modelChoiceExplicit = Boolean(modelChoice)) => ({ name: 'Agent', prompt, modelChoice, modelChoiceExplicit });
const route = (agentId: string) => ({ agentId, graphAgentId: agentId, name: agentId });
function resolver(configs: Record<string, any>, options: { unavailable?: Set<string>; states?: Record<string, 'connected' | 'disconnected' | 'unknown'> } = {}) {
  return new HeartbeatAgentResolver({
    resolveAgent: async id => options.unavailable?.has(id) ? null : route(id),
    findAgent: async id => options.unavailable?.has(id) ? null : ({ enabled: true, status: 'active' }),
    loadAgentConfig: async id => configs[id],
    providerConnectionState: async id => options.states?.[id] ?? 'unknown',
    isCoreAgent: () => false,
  }, undefined, 0);
}

describe('Heartbeat exact picker routing', () => {
  // Story: A model pick runs the shipped Heartbeat agent on exactly that model, even when the agent owns a different model; changing the saved pick affects the next wake without restart.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A8c/A9
  // Catches: the Heartbeat agent binding overriding Jonathon's pin, stale cached defaults, or missing audit provenance.
  it('uses the current exact model pick and records what will run', async() => {
    const subject = resolver({ heartbeat: config('Heartbeat', pin('fixture-a', 'agent-owned')) });
    const first = await subject.resolve('heartbeat', { kind: 'model', choice: pin('fixture-b', 'picked-one') });
    const second = await subject.resolve('heartbeat', { kind: 'model', choice: pin('fixture-a', 'picked-two') });
    expect(first).toMatchObject({ agentId: 'heartbeat', modelChoice: pin('fixture-b', 'picked-one'), metadataModelChoice: pin('fixture-b', 'picked-one'), modelChoiceSource: 'heartbeat_default' });
    expect(first.heartbeatRun).toMatchObject({ assignedAgentId: 'heartbeat', ranAsAgentId: 'heartbeat', fellBack: false, modelChoice: pin('fixture-b', 'picked-one') });
    expect(second.modelChoice).toEqual(pin('fixture-a', 'picked-two'));
  });

  // Story: An agent pick runs that enabled agent with its own explicit model, otherwise it inherits the Heartbeat model default.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A8c/A9
  // Catches: replacing the picked agent, ignoring its binding, or silently routing through another agent.
  it('runs the picked agent and preserves its own model ownership', async() => {
    const own = pin('fixture-b', 'worker-owned');
    const subject = resolver({ worker: config('Worker', own), inherited: config('Inherited'), heartbeat: config('Heartbeat') });
    const selected = await subject.resolve('heartbeat', { kind: 'agent', agentId: 'worker' });
    const inherited = await subject.resolve('heartbeat', { kind: 'agent', agentId: 'inherited' });
    expect(selected).toMatchObject({ agentId: 'worker', modelChoice: own, modelChoiceSource: 'agent', heartbeatRun: { assignedAgentId: 'worker', ranAsAgentId: 'worker', modelChoice: own } });
    expect(inherited).toMatchObject({ agentId: 'inherited', modelChoice: { mode: 'list' }, modelChoiceSource: 'heartbeat_default' });
  });

  // Story: A definitely signed-out exact pin skips quietly, while unknown or timed-out connection status never blocks it.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A10
  // Catches: silent fallback to another provider or treating an inconclusive status check as signed out.
  it('distinguishes definitely disconnected from unknown provider status without swapping routes', async() => {
    const choice = { kind: 'model' as const, choice: pin('fixture-b', 'picked') };
    const disconnected = resolver({ heartbeat: config('Heartbeat') }, { states: { 'fixture-b': 'disconnected' } });
    const unknown = resolver({ heartbeat: config('Heartbeat') }, { states: { 'fixture-b': 'unknown' } });
    const timeout = new HeartbeatAgentResolver({
      resolveAgent: async id => route(id), findAgent: async() => ({ enabled: true, status: 'active' }), loadAgentConfig: async() => config('Heartbeat'),
      providerConnectionState: vi.fn(async() => { throw new Error('timed out'); }), isCoreAgent: () => false,
    }, undefined, 0);
    const signedOutResolution = await disconnected.resolve('heartbeat', choice);
    const unknownResolution = await unknown.resolve('heartbeat', choice);
    const timeoutResolution = await timeout.resolve('heartbeat', choice);
    expect(await disconnected.disconnectedProviderId(signedOutResolution)).toBe('fixture-b');
    expect(disconnected.skipForUnavailableModel(signedOutResolution, new Error('signed out'), 'fixture-b')).toMatchObject({ skipped: true, heartbeatRun: { skipReason: 'picked_model_unavailable:fixture-b' } });
    expect(await unknown.disconnectedProviderId(unknownResolution)).toBeUndefined();
    expect(await timeout.disconnectedProviderId(timeoutResolution)).toBeUndefined();
    expect(unknownResolution).toMatchObject({ agentId: 'heartbeat', modelChoice: choice.choice });
  });

  // Story: A disabled or deleted picked agent skips the wake instead of silently substituting Heartbeat or another agent.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A10
  // Catches: executing a fallback graph after Jonathon's selected agent became unavailable.
  it('skips an unavailable picked agent with auditable provenance', async() => {
    const result = await resolver({ heartbeat: config('Heartbeat') }, { unavailable: new Set(['gone']) }).resolve('heartbeat', { kind: 'agent', agentId: 'gone' });
    expect(result).toMatchObject({ agentId: 'gone', skipped: true, heartbeatRun: { assignedAgentId: 'gone', ranAsAgentId: 'gone', fellBack: false, skipReason: 'picked_agent_unavailable:gone' } });
  });
});

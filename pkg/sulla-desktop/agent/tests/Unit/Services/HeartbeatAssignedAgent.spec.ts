// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { HeartbeatAgentResolver } from '../../../services/HeartbeatAgentResolver';

const pin = (provider: string, model: string) => ({ mode: 'pin' as const, provider, model });
const config = (prompt: string, modelChoice?: any) => ({ name: 'Agent', prompt, ...(modelChoice ? { modelChoice } : {}) });
const route = (agentId: string) => ({ agentId, graphAgentId: agentId, name: agentId });
const heartbeatDefault = { agentId: 'heartbeat', modelChoice: pin('codex', 'gpt-6.2-sol') };
function resolver(configs: Record<string, any>, unavailable = new Set<string>()) {
  return new HeartbeatAgentResolver({
    resolveAgent: async id => unavailable.has(id) ? null : route(id),
    findAgent: async id => unavailable.has(id) ? null : ({ enabled: true, status: 'active' }),
    loadAgentConfig: async id => configs[id],
    isCoreAgent: () => false,
  });
}

describe('Heartbeat assigned-agent routing', () => {
  // Story: With no custom Heartbeat agent, the shipped Heartbeat runs on the Heartbeat default model.
  // Asked: 2026-12-23 · Source: Jonathon binding direction, precedence A
  // Catches: the shipped persona inheriting a chat or stale agent model instead of the Heartbeat default.
  it('uses the Heartbeat default for the shipped Heartbeat agent', async() => {
    const result = await resolver({ heartbeat: config('Locked safety base') }).resolve('heartbeat', heartbeatDefault);
    expect(result).toMatchObject({ agentId: 'heartbeat', metadataModelChoice: heartbeatDefault.modelChoice, modelChoiceSource: 'heartbeat_default', heartbeatRun: { ranAsAgentId: 'heartbeat', modelChoiceSource: 'heartbeat_default', fellBack: false } });
  });

  // Story: An assigned agent's own model wins over the Heartbeat default while its prompt remains active.
  // Asked: 2026-12-23 · Source: Jonathon binding direction, precedence B and Gemini Neon
  // Catches: overwriting the assigned agent pin or dropping its persona when a wake is built.
  it('uses the assigned agent prompt and Gemini Neon pin without a metadata override', async() => {
    const neon = pin('antigravity', 'gemini-4-neon');
    const result = await resolver({ custom: config('Custom operator plus locked safety base', neon), heartbeat: config('Locked safety base') })
      .resolve('heartbeat', { ...heartbeatDefault, agentId: 'custom' });
    expect(result).toMatchObject({ agentId: 'custom', agentConfig: { prompt: 'Custom operator plus locked safety base', modelChoice: neon }, modelChoice: neon, modelChoiceSource: 'agent', heartbeatRun: { assignedAgentId: 'custom', ranAsAgentId: 'custom', fellBack: false, modelChoiceSource: 'agent' } });
    expect(result.metadataModelChoice).toBeUndefined();
  });

  // Story: An assigned agent without a model inherits the Heartbeat default without losing its persona.
  // Asked: 2026-12-23 · Source: Jonathon binding direction, precedence C
  // Catches: routing a model-less assigned persona through chat defaults.
  it('applies the Heartbeat default only when the assigned agent has no model', async() => {
    const result = await resolver({ custom: config('Custom prompt'), heartbeat: config('Locked safety base') })
      .resolve('heartbeat', { ...heartbeatDefault, agentId: 'custom' });
    expect(result).toMatchObject({ agentId: 'custom', agentConfig: { prompt: 'Custom prompt' }, metadataModelChoice: heartbeatDefault.modelChoice, modelChoiceSource: 'heartbeat_default' });
  });

  // Story: An unavailable assigned-agent provider falls back to the shipped Heartbeat and default with explicit provenance.
  // Asked: 2026-12-23 · Source: Jonathon binding provider-unavailable direction
  // Catches: losing the wake, silently swapping the custom pin, or changing normal chat routing.
  it('falls back only after the assigned Gemini Neon pin is unavailable', async() => {
    const neon = pin('antigravity', 'gemini-4-neon');
    const r = resolver({ custom: config('Custom prompt', neon), heartbeat: config('Locked safety base') });
    const initial = await r.resolve('heartbeat', { ...heartbeatDefault, agentId: 'custom' });
    const error = new Error('Provider antigravity is not connected for the selected account');
    expect(r.isProviderUnavailable(neon, error)).toBe(true);
    const result = await r.fallbackForUnavailableModel(initial, 'heartbeat', error);
    expect(result).toMatchObject({ agentId: 'heartbeat', agentConfig: { prompt: 'Locked safety base' }, metadataModelChoice: heartbeatDefault.modelChoice, modelChoiceSource: 'heartbeat_default', heartbeatRun: { assignedAgentId: 'custom', ranAsAgentId: 'heartbeat', fellBack: true, fallbackReason: expect.stringMatching(/^assigned_agent_model_unavailable: antigravity\/gemini-4-neon;/) } });
  });

  // Story: A disabled or deleted Heartbeat assignment falls back safely and records why.
  // Asked: 2026-12-22 · Source: Heartbeat Autopilot acceptance A3
  // Catches: a missing assignment crashing the wake or hiding why the shipped Heartbeat ran.
  it('falls back when the assignment is missing', async() => {
    const result = await resolver({ heartbeat: config('Locked safety base') }, new Set(['gone']))
      .resolve('heartbeat', { ...heartbeatDefault, agentId: 'gone' });
    expect(result.heartbeatRun).toMatchObject({ assignedAgentId: 'gone', ranAsAgentId: 'heartbeat', fellBack: true, fallbackReason: 'assigned_agent_missing' });
  });
});

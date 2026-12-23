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
  // Story: A disabled or deleted Heartbeat assignment falls back safely and records why.
  // Asked: 2026-12-22 · Source: Heartbeat Autopilot acceptance A3
  // Catches: a missing assignment crashing the wake or hiding why the shipped Heartbeat ran.
  it('falls back when the assignment is missing', async() => {
    const result = await resolver({ heartbeat: config('Locked safety base') }, new Set(['gone']))
      .resolve('heartbeat', { ...heartbeatDefault, agentId: 'gone' });
    expect(result.heartbeatRun).toMatchObject({ assignedAgentId: 'gone', ranAsAgentId: 'heartbeat', fellBack: true, fallbackReason: 'assigned_agent_missing' });
  });
});

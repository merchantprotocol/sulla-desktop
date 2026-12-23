// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';
import { HeartbeatAgentResolver } from '../../../services/HeartbeatAgentResolver';

const config = (prompt: string) => ({ name: 'Agent', prompt });
const route = (agentId: string, modelChoice?: any) => ({ agentId, graphAgentId: agentId, name: agentId, modelChoice });

// Story: Jonathon's selected Heartbeat agent runs each wake with its own persona and model pin.
// Asked: 2026-12-22 · Source: Heartbeat Autopilot frozen brief, Epic A / acceptance A1-A2
// Catches: routing the wake as a generic agent or dropping the selected agent's pinned provider/model.
describe('Heartbeat assigned-agent routing', () => {
  it('runs as the selected agent and carries its Antigravity pin into run provenance', async() => {
    const pin = { mode: 'pin' as const, provider: 'antigravity', model: 'gemini-4-neon' };
    const resolver = new HeartbeatAgentResolver({
      getHeartbeatChoice: async() => ({ kind: 'agent', agentId: 'jonathon-heartbeat' }),
      resolveAgent: async id => id === 'jonathon-heartbeat' ? route(id, pin) : route(id),
      findAgent: async() => ({ enabled: true, status: 'active' }),
      loadAgentConfig: async id => config(id === 'jonathon-heartbeat' ? 'Jonathon custom operator persona' : 'Kestrel fallback persona'),
      isCoreAgent: () => false,
    });

    const resolved = await resolver.resolve('sulla-desktop', 'heartbeat');

    expect(resolved).toMatchObject({
      agentId: 'jonathon-heartbeat',
      agentConfig: { prompt: 'Jonathon custom operator persona' },
      modelChoice: pin,
      heartbeatRun: { assignedAgentId: 'jonathon-heartbeat', ranAsAgentId: 'jonathon-heartbeat', fellBack: false, modelChoice: pin },
    });
  });

  // Story: A disabled or deleted Heartbeat assignment falls back safely and records why.
  // Asked: 2026-12-22 · Source: Heartbeat Autopilot acceptance A3
  // Catches: a missing assignment crashing the wake or hiding why Kestrel ran instead.
  it.each([
    ['disabled', { enabled: false, status: 'active' }, 'assigned_agent_disabled'],
    ['deleted', null, 'assigned_agent_missing'],
  ])('falls back to shipped heartbeat when the assignment is %s', async(_case, assigned, reason) => {
    const resolver = new HeartbeatAgentResolver({
      getHeartbeatChoice: async() => ({ kind: 'agent', agentId: 'gone-agent' }),
      resolveAgent: async id => id === 'heartbeat' ? route(id) : null,
      findAgent: async id => id === 'gone-agent' ? assigned : { enabled: true, status: 'active' },
      loadAgentConfig: async id => config(id === 'heartbeat' ? 'Kestrel persona' : 'unexpected'),
      isCoreAgent: () => false,
    });

    await expect(resolver.resolve('sulla-desktop', 'heartbeat')).resolves.toMatchObject({
      agentId: 'heartbeat',
      heartbeatRun: { assignedAgentId: 'gone-agent', ranAsAgentId: 'heartbeat', fellBack: true, fallbackReason: reason },
    });
  });
});

// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { HeartbeatAgentResolver } from '../../../services/HeartbeatAgentResolver';

const frontier = { mode: 'class' as const, class: 'frontier' as const };
const staleRoute = {
  version: 1 as const, slug: 'heartbeat', selected: 0, agentId: 'heartbeat-old',
  candidates: [{ provider: 'antigravity', model: 'gemini-4-neon' }],
} as any;
const config = (modelChoice?: any, explicit = Boolean(modelChoice)) => ({ name: 'Heartbeat', prompt: 'p', modelChoice, modelChoiceExplicit: explicit });
const route = (agentId: string) => ({ agentId, graphAgentId: agentId, name: agentId });

function resolver(opts: {
  configs: Record<string, any>;
  workerRoutes?: Record<string, any>;
  gone?: Record<string, { enabled: boolean; status: string } | null>;
}) {
  return new HeartbeatAgentResolver({
    resolveAgent: async id => (id in (opts.gone ?? {}) ? null : route(id)),
    findAgent: async id => (id in (opts.gone ?? {}) ? opts.gone![id] : { enabled: true, status: 'active' }),
    loadAgentConfig: async id => opts.configs[id],
    resolveWorkerRoute: async id => opts.workerRoutes?.[id],
    isCoreAgent: () => false,
  }, undefined, 0);
}

describe('Heartbeat A4 live-acceptance regressions', () => {
  // Story: With the Heartbeat agent unpinned (class frontier), every wake uses the agent's current definition, never a stale cached pin from an older projected config.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A8c, live acceptance round 3
  // Catches: a stale antigravity/gemini-4-neon route outranking the unpinned definition, so the wake runs on a model Jonathon never chose.
  it('ignores a stale cached pin when the heartbeat agent definition is unpinned', async() => {
    const subject = resolver({ configs: { heartbeat: config(frontier) }, workerRoutes: { heartbeat: staleRoute } });
    const result = await subject.resolve('heartbeat', { kind: 'agent', agentId: 'heartbeat' });
    expect(result.agentId).toBe('heartbeat');
    expect(result.modelChoice).toEqual(frontier);
    expect(JSON.stringify(result.modelChoice)).not.toContain('gemini-4-neon');
    expect(result.heartbeatRun.modelChoice).toEqual(frontier);
  });

  // Story: When the heartbeat agent definition changes, the very next wake follows the new definition.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A8c, live acceptance round 3
  // Catches: the previous definition (or its cached route) still being used after a re-project.
  it('follows the definition on the next wake after it changes', async() => {
    const configs: Record<string, any> = { heartbeat: config(frontier) };
    const workerRoutes: Record<string, any> = { heartbeat: staleRoute };
    const subject = resolver({ configs, workerRoutes });
    const first = await subject.resolve('heartbeat', { kind: 'agent', agentId: 'heartbeat' });
    configs.heartbeat = config({ mode: 'class', class: 'cheap' });
    const second = await subject.resolve('heartbeat', { kind: 'agent', agentId: 'heartbeat' });
    expect(first.modelChoice).toEqual(frontier);
    expect(second.modelChoice).toEqual({ mode: 'class', class: 'cheap' });
  });

  // Story: A pinned heartbeat agent still runs its own pin, and a direct model pick still runs that model.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A8c, live acceptance round 3
  // Catches: the stale-pin fix also discarding legitimate pins.
  it('keeps a real agent pin and a direct model pick', async() => {
    const pin = { mode: 'pin' as const, provider: 'fixture-a', model: 'owned' };
    const picked = { mode: 'pin' as const, provider: 'fixture-b', model: 'picked' };
    const subject = resolver({ configs: { heartbeat: config(pin) } });
    expect((await subject.resolve('heartbeat', { kind: 'agent', agentId: 'heartbeat' })).modelChoice).toEqual(pin);
    expect((await subject.resolve('heartbeat', { kind: 'model', choice: picked })).modelChoice).toEqual(picked);
  });

  // Story: When the picked agent is deleted or disabled, the wake runs as the shipped heartbeat agent and records why.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A3, live acceptance round 3
  // Catches: the wake being skipped (no run at all) instead of falling back, or a fallback with no recorded reason.
  it.each([
    ['deleted', null],
    ['disabled', { enabled: false, status: 'active' }],
  ])('falls back to the heartbeat agent when the picked agent is %s', async(_name, definition) => {
    const subject = resolver({ configs: { heartbeat: config(frontier) }, gone: { picked: definition } });
    const result = await subject.resolve('heartbeat', { kind: 'agent', agentId: 'picked' });
    expect(result.skipped).toBeFalsy();
    expect(result.agentId).toBe('heartbeat');
    expect(result.heartbeatRun).toMatchObject({ assignedAgentId: 'picked', ranAsAgentId: 'heartbeat', fellBack: true });
    expect(result.heartbeatRun.skipReason).toBeUndefined();
    expect(result.heartbeatRun.fallbackReason).toMatch(/picked/);
  });
});

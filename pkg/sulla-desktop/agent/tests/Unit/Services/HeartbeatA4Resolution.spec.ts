// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { HeartbeatAgentResolver } from '../../../services/HeartbeatAgentResolver';
import { WorkerModelBindingPendingPublication } from '../../../services/WorkerModelRouting';

const frontier = { mode: 'class' as const, class: 'frontier' as const };
const config = (modelChoice?: any, explicit = Boolean(modelChoice)) => ({ name: 'Heartbeat', prompt: 'p', modelChoice, modelChoiceExplicit: explicit });
const route = (agentId: string) => ({ agentId, graphAgentId: agentId, name: agentId });

function resolver(opts: {
  configs: Record<string, any>;
  resolveWorkerRoute?: (id: string) => Promise<any>;
  gone?: Record<string, { enabled: boolean; status: string } | null>;
}) {
  return new HeartbeatAgentResolver({
    resolveAgent: async id => (id in (opts.gone ?? {}) ? null : route(id)),
    findAgent: async id => (id in (opts.gone ?? {}) ? opts.gone![id] : { enabled: true, status: 'active' }),
    loadAgentConfig: async id => opts.configs[id],
    resolveWorkerRoute: opts.resolveWorkerRoute ?? (async() => undefined),
    isCoreAgent: () => false,
  }, undefined, 0);
}

describe('Heartbeat A4 live-acceptance regressions', () => {
  // Story: With the Heartbeat agent unpinned (class frontier) and no model mapping of its own, every wake uses the agent definition's model_choice path (Heartbeat's default), not an old pin.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A8c, live acceptance round 3
  // Catches: an unpinned heartbeat agent resolving to a model Jonathon never chose after its stale mapping was removed.
  it('runs the heartbeat default when the agent is unpinned and has no mapping', async() => {
    const subject = resolver({ configs: { heartbeat: config(frontier, false) } });
    const result = await subject.resolve('heartbeat', { kind: 'agent', agentId: 'heartbeat' });
    expect(result.agentId).toBe('heartbeat');
    expect(result.modelChoiceSource).toBe('heartbeat_default');
    expect(result.modelChoice).toEqual({ mode: 'list' });
    expect(result.workerModelRoute).toBeUndefined();
  });

  // Story: When the heartbeat agent definition changes, the very next wake follows the new definition.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A8c, live acceptance round 3
  // Catches: the previous definition still being used after a re-project.
  it('follows the definition on the next wake after it changes', async() => {
    const configs: Record<string, any> = { heartbeat: config(frontier, false) };
    const subject = resolver({ configs });
    const first = await subject.resolve('heartbeat', { kind: 'agent', agentId: 'heartbeat' });
    configs.heartbeat = config({ mode: 'class', class: 'cheap' });
    const second = await subject.resolve('heartbeat', { kind: 'agent', agentId: 'heartbeat' });
    expect(first.modelChoiceSource).toBe('heartbeat_default');
    expect(second).toMatchObject({ modelChoiceSource: 'agent', modelChoice: { mode: 'class', class: 'cheap' } });
  });

  // Story: A pinned heartbeat agent still runs its own pin, and a direct model pick still runs that model without consulting the agent's mapping.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A8c, live acceptance round 3
  // Catches: the fix discarding legitimate pins, or a model default being deferred by the agent's unsettled model mapping.
  it('keeps a real agent pin and a direct model pick', async() => {
    const pin = { mode: 'pin' as const, provider: 'fixture-a', model: 'owned' };
    const picked = { mode: 'pin' as const, provider: 'fixture-b', model: 'picked' };
    const resolveWorkerRoute = vi.fn(async() => { throw new WorkerModelBindingPendingPublication('pending') });
    const subject = resolver({ configs: { heartbeat: config(pin) } });
    expect((await subject.resolve('heartbeat', { kind: 'agent', agentId: 'heartbeat' })).modelChoice).toEqual(pin);

    const pickedOnly = resolver({ configs: { heartbeat: config(pin) }, resolveWorkerRoute });
    const result = await pickedOnly.resolve('heartbeat', { kind: 'model', choice: picked });
    expect(result).toMatchObject({ modelChoice: picked, modelChoiceSource: 'heartbeat_default' });
    expect(result.deferred).toBeFalsy();
    expect(resolveWorkerRoute).not.toHaveBeenCalled();
  });

  // Story: When the picked agent is deleted or disabled, the wake runs as the shipped heartbeat agent and records why.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A3, live acceptance round 3
  // Catches: the wake being skipped (no run at all) instead of falling back, or a fallback with no recorded reason.
  it.each([
    ['deleted', null, 'picked_agent_deleted:picked'],
    ['disabled', { enabled: false, status: 'active' }, 'picked_agent_disabled:picked'],
  ])('falls back to the heartbeat agent when the picked agent is %s', async(_name, definition, reason) => {
    const subject = resolver({ configs: { heartbeat: config(frontier) }, gone: { picked: definition } });
    const result = await subject.resolve('heartbeat', { kind: 'agent', agentId: 'picked' });
    expect(result.skipped).toBeFalsy();
    expect(result.failed).toBeFalsy();
    expect(result.agentId).toBe('heartbeat');
    expect(result.heartbeatRun).toMatchObject({ assignedAgentId: 'picked', ranAsAgentId: 'heartbeat', fellBack: true, fallbackReason: reason });
    expect(result.heartbeatRun.skipReason).toBeUndefined();
  });

  // Story: If even the shipped heartbeat agent cannot run, the wake is recorded failed with the reason, never skipped or done.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A3, live acceptance round 3
  // Catches: a wake with no runnable agent being silently skipped and reported as completed.
  it('fails the wake when the heartbeat agent is also unavailable', async() => {
    const subject = resolver({ configs: {}, gone: { picked: null, heartbeat: null } });
    const result = await subject.resolve('heartbeat', { kind: 'agent', agentId: 'picked' });
    expect(result.failed).toBe(true);
    expect(result.skipped).toBeFalsy();
    expect(result.heartbeatRun.failureReason).toBe('heartbeat_agent_unavailable: picked_agent_deleted:picked; picked_agent_deleted:heartbeat');
  });
});

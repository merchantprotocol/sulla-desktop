// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { WakeAdmission } from './WakeAdmission';
import type { WakeAdmissionTimers } from './WakeAdmissionTypes';

// The runtime composition root pulls in Electron; every gate under test receives its admission explicitly.
vi.mock('@pkg/main/power/WakeAdmissionRuntime', () => ({
  getWakeAdmission: () => { throw new Error('start-path specs must inject their own WakeAdmission') },
}));

class ManualTime {
  now = 0;
  private sequence = 0;
  private readonly pending = new Map<number, { at:number; callback:() => void }>();

  readonly timers:WakeAdmissionTimers = {
    setTimeout: (callback, milliseconds) => {
      const id = ++this.sequence;
      this.pending.set(id, { at: this.now + milliseconds, callback });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: timer => { this.pending.delete(timer as unknown as number) },
  };

  async advance(milliseconds:number):Promise<void> {
    const target = this.now + milliseconds;
    while (true) {
      const next = [...this.pending.entries()].sort((left, right) => left[1].at - right[1].at || left[0] - right[0])[0];
      if (!next || next[1].at > target) break;
      this.now = next[1].at;
      this.pending.delete(next[0]);
      next[1].callback();
      await settle();
    }
    this.now = target;
    await settle();
  }
}

async function settle():Promise<void> {
  for (let index = 0; index < 20; index++) await Promise.resolve();
}

function admission() {
  const time = new ManualTime();
  const gate = new WakeAdmission({
    startupProtectionMs: 60_000,
    wakeProtectionMs: 60_000,
  }, { now: () => time.now }, time.timers);
  return { gate, time };
}

class FakeChildProcess extends EventEmitter {
  kill = vi.fn();
}
describe('W3 gates enforce the shared admission at runtime', () => {
  // Story: Jonathon's waiting agents never spawn a model CLI while the Mac sleeps
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W2/W3
  // Catches: ModelCliStartAdmission invoking the spawn factory before WakeAdmission admits it
  it('ModelCliStartAdmission does not call the spawn factory until the shared admission admits it', async() => {
    const { ModelCliStartAdmission } = await import('@pkg/agent/languagemodels/ModelCliStartAdmission');
    const { gate } = admission();
    gate.onSuspend();
    const child = new FakeChildProcess();
    const spawn = vi.fn(() => {
      queueMicrotask(() => child.emit('spawn'));
      return child as never;
    });

    const started = new ModelCliStartAdmission(() => gate).start(undefined, 'automatic', spawn);
    await settle();
    expect(spawn).not.toHaveBeenCalled();
    expect(gate.status()).toMatchObject({ waitingFor: 'suspended', queuedLaunches: 1 });

    gate.onResume();
    await expect(started).resolves.toBe(child);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  // Story: Jonathon's wake backlog of automatic agent containers is spread at 2 per 10 seconds
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W1/W3
  // Catches: AgentContainerStartAdmission submitting as a non-container kind or human priority, escaping the wake-rate budget
  it('AgentContainerStartAdmission submits delegated starts as automatic containers under the wake-rate budget', async() => {
    const { AgentContainerStartAdmission } = await import('@pkg/agent/services/AgentContainerStartAdmission');
    const { gate, time } = admission();
    gate.onResume();
    const containerGate = new AgentContainerStartAdmission(gate);
    const state = { metadata: {}, messages: [] } as never;
    const startedAt:number[] = [];
    const starts = Array.from({ length: 3 }, () => containerGate.admit('delegated', state, undefined, async() => { startedAt.push(time.now) }));
    await settle();
    expect(startedAt).toEqual([0, 0]);
    expect(gate.status()).toMatchObject({ waitingFor: 'wake-rate', automaticStartsInWindow: 2 });
    await time.advance(10_000);
    await Promise.all(starts);
    expect(startedAt).toEqual([0, 0, 10_000]);
  });

  // Story: Jonathon's Mac does not run container prune while it is recovering from wake
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W3
  // Catches: the prune scheduler removing containers during wake protection instead of deferring to the next tick
  it('AgentContainerPruneScheduler defers prune during wake protection and runs once it clears', async() => {
    const { AgentContainerPruneScheduler } = await import('@pkg/main/agentContainerPrune/AgentContainerPruneScheduler');
    const { gate, time } = admission();
    const pruner = { runScheduledPass: vi.fn(async() => ({}) as never) };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const scheduler = new AgentContainerPruneScheduler(pruner, logger as never, 60_000, 1_000, undefined, () => gate.maintenanceDeferral());

    gate.onResume();
    await scheduler.runNow();
    expect(pruner.runScheduledPass).not.toHaveBeenCalled();

    await time.advance(60_000);
    await scheduler.runNow();
    expect(pruner.runScheduledPass).toHaveBeenCalledTimes(1);
  });

  // Story: Jonathon's deferred prune during wake protection consumes no launch slot, leaving the full start budget for agents
  // Asked: 2026-12-22 · Source: Memory/sulla/wake-safeguards/ACCEPTANCE.md W6
  // Catches: prune deferral entering admission as a launch and reducing or delaying the agent starts Jonathon requested
  it('deferring prune leaves wake-admission launch counters and queue unchanged', async() => {
    const { AgentContainerPruneScheduler } = await import('@pkg/main/agentContainerPrune/AgentContainerPruneScheduler');
    const { gate } = admission();
    const pruner = { runScheduledPass: vi.fn(async() => ({}) as never) };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const scheduler = new AgentContainerPruneScheduler(pruner, logger as never, 60_000, 1_000, undefined, () => gate.maintenanceDeferral());

    gate.onResume();
    const before = gate.status();
    await scheduler.runNow();
    const after = gate.status();

    expect(pruner.runScheduledPass).not.toHaveBeenCalled();
    expect(after).toMatchObject({
      activeLaunches: before.activeLaunches,
      queuedLaunches: before.queuedLaunches,
      automaticStartsInWindow: before.automaticStartsInWindow,
    });
  });

});

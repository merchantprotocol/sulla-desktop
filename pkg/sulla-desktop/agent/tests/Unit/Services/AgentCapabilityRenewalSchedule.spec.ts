// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story B1 (Jonathon, 2026-12-23, Remove-the-band-aids brief, Memory/sulla/remove-bandaids/BRIEF.md):
// agent capabilities keep being renewed from ONE app-wide schedule, not one timer or guest command burst per agent,
// and an agent whose renewal fails is ended (B4 'capability renewal failed').

import { describe, expect, it, vi } from 'vitest';

import { AgentCapabilityRenewalSchedule, type AgentCapabilityRenewal, type RenewalClock } from '../../../services/AgentCapabilityRenewalSchedule';

function fakeClock() {
  let tick: (() => void) | undefined;
  const clock = {
    setInterval:   vi.fn((callback: () => void, _ms: number) => { tick = callback; return 'h' }),
    clearInterval: vi.fn(() => { tick = undefined }),
  } satisfies RenewalClock;
  return { clock, fire: () => tick?.() };
}

const flush = async() => { for (let i = 0; i < 10; i++) await Promise.resolve() };
const quick = (): AgentCapabilityRenewal => ({ renew: vi.fn(async() => {}), failed: vi.fn() });

describe('AgentCapabilityRenewalSchedule', () => {
  it('uses one timer for any number of agents, only while some are registered', () => {
    const { clock } = fakeClock();
    const schedule = new AgentCapabilityRenewalSchedule(300_000, clock);
    const stops = Array.from({ length: 20 }, () => schedule.register(quick()));
    expect(clock.setInterval).toHaveBeenCalledOnce();
    expect(clock.setInterval.mock.calls[0][1]).toBe(300_000);
    stops.slice(0, 19).forEach(stop => stop());
    expect(clock.clearInterval).not.toHaveBeenCalled();
    stops[19]();
    expect(clock.clearInterval).toHaveBeenCalledOnce();
    expect(schedule.size).toBe(0);
  });

  it('renews every registered agent on each tick', async() => {
    const { clock, fire } = fakeClock();
    const schedule = new AgentCapabilityRenewalSchedule(300_000, clock);
    const all = [quick(), quick(), quick()];
    all.forEach(renewal => schedule.register(renewal));
    fire();
    await flush();
    all.forEach(renewal => expect(renewal.renew).toHaveBeenCalledOnce());
  });

  it('never runs more than 8 renewals at once', async() => {
    const { clock } = fakeClock();
    const schedule = new AgentCapabilityRenewalSchedule(300_000, clock);
    let active = 0; let peak = 0; let done = 0;
    const gates: Array<() => void> = [];
    for (let i = 0; i < 20; i++) {
      schedule.register({
        renew: () => new Promise<void>(resolve => {
          active++; peak = Math.max(peak, active);
          gates.push(() => { active--; done++; resolve() });
        }),
        failed: vi.fn(),
      });
    }
    const sweep = schedule.sweep();
    await flush();
    expect(active).toBe(8);
    while (done < 20) { gates.splice(0).forEach(open => open()); await flush() }
    await sweep;
    expect(peak).toBe(8);
  });

  it('skips an agent whose previous renewal is still running', async() => {
    const { clock } = fakeClock();
    const schedule = new AgentCapabilityRenewalSchedule(300_000, clock);
    let finish!: () => void;
    const slow: AgentCapabilityRenewal = { renew: vi.fn(() => new Promise<void>(resolve => { finish = resolve })), failed: vi.fn() };
    schedule.register(slow);
    const first = schedule.sweep();
    await flush();
    await schedule.sweep();
    expect(slow.renew).toHaveBeenCalledOnce();
    finish();
    await first;
    vi.mocked(slow.renew).mockImplementation(async() => {});
    await schedule.sweep();
    expect(slow.renew).toHaveBeenCalledTimes(2);
  });

  it('calls failed() once for a rejected renewal and keeps renewing the others', async() => {
    const { clock } = fakeClock();
    const schedule = new AgentCapabilityRenewalSchedule(300_000, clock);
    const boom = new Error('session gone');
    const bad: AgentCapabilityRenewal = { renew: vi.fn(async() => { throw boom }), failed: vi.fn() };
    const good = quick();
    schedule.register(bad);
    schedule.register(good);
    await schedule.sweep();
    expect(bad.failed).toHaveBeenCalledOnce();
    expect(bad.failed).toHaveBeenCalledWith(boom);
    expect(good.renew).toHaveBeenCalledOnce();
    expect(good.failed).not.toHaveBeenCalled();
  });

  it('does not renew an agent that closed (unregistered), even one still waiting in a sweep', async() => {
    const { clock } = fakeClock();
    const schedule = new AgentCapabilityRenewalSchedule(300_000, clock, 1);
    let finish!: () => void;
    const first: AgentCapabilityRenewal = { renew: vi.fn(() => new Promise<void>(resolve => { finish = resolve })), failed: vi.fn() };
    const waiting = quick();
    const closed = quick();
    schedule.register(first);
    const stopWaiting = schedule.register(waiting);
    const stopClosed = schedule.register(closed);
    stopClosed();
    const sweep = schedule.sweep();
    await flush();
    stopWaiting(); // closes while queued behind the first renewal
    finish();
    await sweep;
    expect(waiting.renew).not.toHaveBeenCalled();
    expect(closed.renew).not.toHaveBeenCalled();
  });
});

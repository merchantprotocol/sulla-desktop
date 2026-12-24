// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story B1 — "With 20 agents idle the host spawns 0 per-agent processes for liveness, and a dead container is
// noticed within 2 s via the event stream" (Jonathon, 2026-12-23, Remove-the-band-aids brief, Memory/sulla/remove-bandaids/BRIEF.md).
// Every case below is a way a running agent either gets wrongly ended or is never noticed dead.

import { describe, expect, it, vi } from 'vitest';

import {
  AgentContainerEventStream,
  AgentContainerEventStreamWakeBinding,
  type AgentContainerEventClock,
  type AgentContainerEventSource,
  type AgentContainerGoneDetail,
} from '../../../services/AgentContainerEventStream';
import { AgentRuntimeWorkloads } from '../../../services/AgentRuntimeWorkloads';

class FakeClock implements AgentContainerEventClock {
  now(): number { return 0 }
}

class FakeSource implements AgentContainerEventSource {
  readonly opened: Array<{ onLine: (line: string) => void; onEnd: (reason: string) => void; stopped: boolean }> = [];
  open(onLine: (line: string) => void, onEnd: (reason: string) => void) {
    const conn = { onLine, onEnd, stopped: false };
    this.opened.push(conn);
    return { stop: () => { conn.stopped = true } };
  }
  get last() { return this.opened[this.opened.length - 1] }
}

const flush = async() => { for (let i = 0; i < 10; i++) await Promise.resolve() };
const event = (action: string, name: string, exitCode?: string) => JSON.stringify({ Action: action, Actor: { Attributes: { name, ...exitCode ? { exitCode } : {} } } });
const running = (...names: string[]) => names.map(name => ({ Names: name, State: 'running' }));

// One reconcile lists every watched workload by its exact label (shared-workspaces S2-b, b3e879c92):
// sandboxed agents AND shared workspaces. Count reconciles per label, and require every label each time.
function expectReconciles(list: { mock: { calls: unknown[][] } }, times: number) {
  const selectors = AgentRuntimeWorkloads.ALL.labelSelectors;
  expect(list.mock.calls).toHaveLength(times * selectors.length);
  for (const selector of selectors) expect(list.mock.calls.filter(([label]) => label === selector)).toHaveLength(times);
}

function setup(rows: any[] = []) {
  const clock = new FakeClock();
  const source = new FakeSource();
  const state = {
    list:    vi.fn(async(_label: string): Promise<any[]> => rows),
    inspect: vi.fn(async(_id: string): Promise<any> => ({ State: { Running: false, Status: 'exited', ExitCode: 137, OOMKilled: false } })),
  };
  const warn = vi.fn();
  const stream = new AgentContainerEventStream(source, state, clock, { info: () => {}, warn });
  // A healthy stream delivers the new container's own `start` event before its lifecycle subscribes; mirror that
  // unless the case is about a silent stream.
  const gone = (name: string, announce = true) => {
    if (announce && stream.connected) source.last.onLine(event('start', name));
    const listener = vi.fn<(detail: AgentContainerGoneDetail) => void>();
    const unsubscribe = stream.subscribe(name, listener);
    return { listener, unsubscribe };
  };
  return { clock, source, state, stream, gone, warn };
}

describe('AgentContainerEventStream liveness', () => {
  // Story: B1 — idle agents cost no per-agent liveness work, a dead one is noticed at once
  // Catches: a per-agent poll/process coming back, or a die event not ending the agent
  it('watches 20 idle agents with one process and no inspects, and reports a dead one without waiting on a timer', async() => {
    const names = Array.from({ length: 20 }, (_, i) => `agent-${ i }`);
    const { source, state, stream, gone } = setup(running(...names));
    const subs = names.map(n => gone(n));
    await flush();
    expect(source.opened).toHaveLength(1);
    expect(state.inspect).not.toHaveBeenCalled();
    expectReconciles(state.list, 1);
    expect(subs.every(s => s.listener.mock.calls.length === 0)).toBe(true);

    source.last.onLine(event('die', 'agent-7', '137'));
    await flush();
    expect(subs[7].listener).toHaveBeenCalledOnce();
    expect(subs[7].listener.mock.calls[0][0]).toMatchObject({ source: 'die', status: 'exited', exitCode: 137, missing: false });
    expect(subs.filter((_, i) => i !== 7).every(s => s.listener.mock.calls.length === 0)).toBe(true);
    expect(stream.size).toBe(19);
  });

  it('ignores a death event when the container is still running', async() => {
    const { source, state, gone } = setup(running('a'));
    const { listener } = gone('a');
    await flush();
    state.inspect.mockResolvedValue({ State: { Running: true } });
    source.last.onLine(event('oom', 'a'));
    await flush();
    expect(state.inspect).toHaveBeenCalledOnce();
    expect(listener).not.toHaveBeenCalled();
  });

  it('still reports the death when kill is confirmed Running and die arrives during that inspect', async() => {
    const { source, state, gone } = setup(running('a'));
    const { listener } = gone('a');
    await flush();
    let finishFirst!: (value: any) => void;
    state.inspect.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve }));
    state.inspect.mockResolvedValueOnce({ State: { Running: false, Status: 'exited', ExitCode: 137 } });
    source.last.onLine(event('kill', 'a'));
    source.last.onLine(event('die', 'a', '137'));
    await flush();
    expect(listener).not.toHaveBeenCalled();
    finishFirst({ State: { Running: true } });
    await flush();
    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.calls[0][0]).toMatchObject({ source: 'die', missing: false });
  });

  it('reports a container that no longer exists as missing', async() => {
    const { source, state, gone } = setup(running('a'));
    const { listener } = gone('a');
    await flush();
    state.inspect.mockRejectedValue(new Error('Error: No such container: a'));
    source.last.onLine(event('destroy', 'a'));
    await flush();
    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.calls[0][0]).toMatchObject({ source: 'destroy', missing: true });
  });

  it('never ends an agent because the inspect transport failed; it reconnects and reconciles instead', async() => {
    const { source, state, gone } = setup(running('a'));
    const { listener } = gone('a');
    await flush();
    state.inspect.mockRejectedValue(new Error('vm unreachable'));
    source.last.onLine(event('die', 'a'));
    await flush();
    expect(listener).not.toHaveBeenCalled();
    expect(source.opened[0].stopped).toBe(true);
    expect(source.opened).toHaveLength(2); // one immediate reconnect, no timer
    expectReconciles(state.list, 2);
    expect(listener).not.toHaveBeenCalled();
  });

  it('reconnects after the stream ends and reports only the subscribed containers that are missing or stopped', async() => {
    const { source, state, gone } = setup(running('a', 'b', 'c'));
    const a = gone('a'); const b = gone('b'); const c = gone('c');
    await flush();
    state.list.mockResolvedValue([{ Names: '/a', State: 'running' }, { Names: 'b', State: 'exited', Status: 'Exited (1)' }]);
    source.last.onEnd('exited 1');
    expect(a.listener).not.toHaveBeenCalled(); // nothing is reported by the broken stream alone
    expect(b.listener).not.toHaveBeenCalled();
    await flush();
    expect(source.opened).toHaveLength(2);
    expect(a.listener).not.toHaveBeenCalled();
    expect(b.listener).toHaveBeenCalledOnce();
    expect(b.listener.mock.calls[0][0]).toMatchObject({ source: 'reconcile', status: 'exited', missing: false });
    expect(c.listener).toHaveBeenCalledOnce();
    expect(c.listener.mock.calls[0][0]).toMatchObject({ source: 'reconcile', missing: true });
  });

  it('never aborts when the container list fails; it reconnects once and that reconcile decides', async() => {
    const { source, state, gone } = setup();
    state.list.mockRejectedValueOnce(new Error('docker down'));
    state.list.mockResolvedValue(running('a'));
    const { listener } = gone('a');
    await flush();
    expect(listener).not.toHaveBeenCalled();
    expect(source.opened[0].stopped).toBe(true);
    expect(source.opened).toHaveLength(2);
    expect(listener).not.toHaveBeenCalled();
  });

  it('checks a container that died before it was subscribed (start/subscribe race), unless it started again', async() => {
    const { source, state, gone } = setup(running('other'));
    gone('other');
    await flush();
    source.last.onLine(event('die', 'late'));
    const late = gone('late', false);
    await flush();
    expect(state.inspect).toHaveBeenCalledWith('late');
    expect(late.listener).toHaveBeenCalledOnce();
    expect(late.listener.mock.calls[0][0]).toMatchObject({ source: 'start-race' });

    state.inspect.mockClear();
    source.last.onLine(event('die', 'again'));
    source.last.onLine(event('start', 'again'));
    const again = gone('again', false);
    await flush();
    expect(state.inspect).not.toHaveBeenCalled();
    expect(again.listener).not.toHaveBeenCalled();
  });

  // Story: B1 — launching a retained (already running) container does not needlessly restart a healthy event stream
  // Asked: 2026-12-23 · Source: remove-the-band-aids brief B1 + Opus r4 should-fix (manager direction 2026-12-24)
  // Catches: a reused container (Docker sends no start) on a stream that already delivered lines being treated as hung, so every reuse restarts docker events
  it('does not restart a stream for a reused container once the connection has delivered lines', async() => {
    const { source, state, stream, gone } = setup(running('a', 'b'));
    gone('a');
    await flush();
    source.last.onLine(event('start', 'x')); // the connection delivers a line
    gone('c', false); // a later subscribe consumes the "alive since last subscribe" evidence
    await flush();
    const listener = vi.fn<(detail: AgentContainerGoneDetail) => void>();
    stream.subscribe('b', listener, { reused: true }); // no start event for a reused container
    await flush();
    expect(source.opened).toHaveLength(1);
    expect(source.opened[0].stopped).toBe(false);
    expectReconciles(state.list, 1);
    expect(listener).not.toHaveBeenCalled();
  });

  // Story: B1 — a dead container is noticed even when the event stream has silently hung
  // Asked: 2026-12-23 · Source: remove-the-band-aids brief B1 + Opus r3 S-C (manager direction 2026-12-24)
  // Catches: a hung `docker events` stream never restarted, so a container that died in the silence is never aborted
  it('restarts a stream that stayed silent since the previous subscribe, and the reconcile ends a container that died meanwhile', async() => {
    const { source, state, gone } = setup(running('a'));
    const a = gone('a');
    await flush();
    const b = gone('b', false); // no line since the previous subscribe
    await flush();
    expect(source.opened[0].stopped).toBe(true);
    expect(source.opened).toHaveLength(2);
    expectReconciles(state.list, 2);
    expect(a.listener).not.toHaveBeenCalled();
    expect(b.listener).toHaveBeenCalledOnce();
    expect(b.listener.mock.calls[0][0]).toMatchObject({ source: 'reconcile', missing: true });

    // A healthy stream (the new container's start event arrived) is left alone.
    gone('c');
    await flush();
    expect(source.opened).toHaveLength(2);
  });

  // Story: B1 — a late answer about an earlier container never aborts a newer one of the same name
  // Asked: 2026-12-23 · Source: remove-the-band-aids brief B1 + Opus r3 S-D (manager direction 2026-12-24)
  // Catches: a confirm dropped by wake() still notifying the next subscription of that name
  it.each([
    ['an exited inspect', () => ({ State: { Running: false, Status: 'exited', ExitCode: 1 } })],
    ['a no-such-container error', () => { throw new Error('No such container: a') }],
  ])('does not notify when wake() dropped the confirm and %s arrives afterwards', async(_label, answer) => {
    const { source, state, stream, gone } = setup(running('a'));
    const { listener } = gone('a');
    await flush();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve });
    state.inspect.mockImplementation(async() => { await gate; return answer() });
    source.last.onLine(event('die', 'a'));
    await flush();
    expect(state.inspect).toHaveBeenCalledOnce();

    stream.wake('system resume'); // drops the in-flight confirm; the fresh reconcile sees 'a' running
    await flush();
    release();
    await flush();
    expect(listener).not.toHaveBeenCalled();
  });

  // Story: B1 — a dropped confirm about an earlier container never aborts a later container of the same name
  // Asked: 2026-12-23 · Source: remove-the-band-aids brief B1 + Opus r3 S-D (manager direction 2026-12-24)
  // Catches: a stale confirm (dropped by wake()) landing after a NEW subscription for the same name and notifying it
  it('does not notify a later subscription of the same name when a dropped confirm answers late', async() => {
    const { source, state, stream, gone } = setup(running('a'));
    const first = gone('a');
    await flush();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve });
    state.inspect.mockImplementation(async() => { await gate; return { State: { Running: false, Status: 'exited', ExitCode: 1 } } });
    source.last.onLine(event('die', 'a'));
    await flush();
    stream.wake('system resume');
    await flush();
    first.unsubscribe();
    const second = gone('a'); // the replacement container, same name
    await flush();
    release();
    await flush();
    expect(first.listener).not.toHaveBeenCalled();
    expect(second.listener).not.toHaveBeenCalled();
  });

  it('stops its one process when the last subscriber leaves', async() => {
    const { source, stream, gone } = setup(running('a', 'b'));
    const a = gone('a'); const b = gone('b');
    await flush();
    a.unsubscribe();
    expect(stream.connected).toBe(true);
    b.unsubscribe();
    expect(source.opened[0].stopped).toBe(true);
    expect(stream.connected).toBe(false);
  });

  // Story: B3 — no retry timer or backoff; recovery is driven by real events
  // Catches: a retry loop/timer returning, or a stream that stays dead after resume/VM ready
  it('reconnects once at once, then waits for wake() instead of retrying on a timer; wake restarts it', async() => {
    const { source, stream, gone } = setup(running('a'));
    gone('a');
    await flush();
    source.last.onEnd('dropped');
    await flush();
    expect(source.opened).toHaveLength(2);
    source.last.onEnd('dropped again');
    await flush();
    expect(source.opened).toHaveLength(2);
    expect(stream.connected).toBe(false);
    expect(stream.waitingForWake).toBe(true);

    stream.wake('system resume');
    await flush();
    expect(source.opened).toHaveLength(3);
    expect(stream.connected).toBe(true);
  });

  it('wake() force-restarts a stream that still looks connected and reconciles; a line gives the immediate reconnect back', async() => {
    const { source, state, stream, gone } = setup(running('a'));
    const { listener } = gone('a');
    await flush();
    stream.wake('screen unlock');
    await flush();
    expect(source.opened[0].stopped).toBe(true);
    expect(source.opened).toHaveLength(2);
    expectReconciles(state.list, 2);
    expect(listener).not.toHaveBeenCalled();

    source.last.onEnd('dropped');
    source.last.onEnd('ignored duplicate end from the same connection');
    await flush();
    expect(source.opened).toHaveLength(3);
    source.last.onLine(event('start', 'a'));
    source.last.onEnd('dropped later');
    await flush();
    expect(source.opened).toHaveLength(4);
  });

  it('never reopens the process after shutdown, even on wake or a new subscription', async() => {
    const { source, stream, gone } = setup(running('a'));
    gone('a');
    await flush();
    stream.shutdown();
    expect(source.opened[0].stopped).toBe(true);
    stream.wake('system resume');
    gone('b');
    await flush();
    expect(source.opened).toHaveLength(1);
  });
});

describe('AgentContainerEventStreamWakeBinding', () => {
  // Story: B1/B3 — resume, unlock and VM-ready wake the event stream; quit stops it
  it('wakes on resume, unlock and a transition into a ready VM state only, and shuts down on will-quit', () => {
    const stream = { wake: vi.fn(), shutdown: vi.fn() };
    const handlers: Record<string, (arg?: any) => void> = {};
    const reg = (event: string, listener: (arg?: any) => void) => { handlers[event] = listener };
    new AgentContainerEventStreamWakeBinding(stream).attach({
      power:   { on: reg },
      runtime: { on: reg },
      app:     { once: reg },
    });
    handlers['resume']();
    handlers['unlock-screen']();
    expect(stream.wake).toHaveBeenCalledTimes(2);
    handlers['k8s-check-state']({ state: 'STARTING' });
    expect(stream.wake).toHaveBeenCalledTimes(2);
    handlers['k8s-check-state']({ state: 'STARTED' });
    handlers['k8s-check-state']({ state: 'STARTED' });
    expect(stream.wake).toHaveBeenCalledTimes(3);
    handlers['will-quit']();
    expect(stream.shutdown).toHaveBeenCalledOnce();
  });
});

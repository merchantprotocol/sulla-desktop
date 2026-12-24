// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story B1 — "With 20 agents idle the host spawns 0 per-agent processes for liveness, and a dead container is
// noticed within 2 s via the event stream" (Jonathon, 2026-12-23, Remove-the-band-aids brief, Memory/sulla/remove-bandaids/BRIEF.md).
// Every case below is a way a running agent either gets wrongly ended or is never noticed dead.

import { describe, expect, it, vi } from 'vitest';

import {
  AgentContainerEventStream,
  type AgentContainerEventClock,
  type AgentContainerEventSource,
  type AgentContainerGoneDetail,
} from '../../../services/AgentContainerEventStream';

class FakeClock implements AgentContainerEventClock {
  private time = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; callback: () => void }>();
  now(): number { return this.time }
  setTimeout(callback: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, callback });
    return id;
  }
  clearTimeout(handle: unknown): void { this.timers.delete(handle as number) }
  get pending(): number { return this.timers.size }
  /** Delay of the one scheduled reconnect, from now. */
  get nextDelay(): number { return Math.min(...[...this.timers.values()].map(t => t.at - this.time)) }
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.time = due[1].at;
      due[1].callback();
    }
    this.time = target;
  }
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

function setup(rows: any[] = []) {
  const clock = new FakeClock();
  const source = new FakeSource();
  const state = {
    list:    vi.fn(async(_label: string): Promise<any[]> => rows),
    inspect: vi.fn(async(_id: string): Promise<any> => ({ State: { Running: false, Status: 'exited', ExitCode: 137, OOMKilled: false } })),
  };
  const warn = vi.fn();
  const stream = new AgentContainerEventStream(source, state, clock, { info: () => {}, warn });
  const gone = (name: string) => {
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
    const { source, state, stream, gone, clock } = setup(running(...names));
    const subs = names.map(gone);
    await flush();
    expect(source.opened).toHaveLength(1);
    expect(state.inspect).not.toHaveBeenCalled();
    expect(state.list).toHaveBeenCalledOnce();
    expect(subs.every(s => s.listener.mock.calls.length === 0)).toBe(true);

    source.last.onLine(event('die', 'agent-7', '137'));
    await flush();
    expect(clock.pending).toBe(0); // no poll interval or timer was needed to notice it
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
    const { source, state, gone, clock } = setup(running('a'));
    const { listener } = gone('a');
    await flush();
    state.inspect.mockRejectedValue(new Error('vm unreachable'));
    source.last.onLine(event('die', 'a'));
    await flush();
    expect(listener).not.toHaveBeenCalled();
    expect(source.opened[0].stopped).toBe(true);
    clock.advance(1_000);
    await flush();
    expect(source.opened).toHaveLength(2);
    expect(state.list).toHaveBeenCalledTimes(2);
    expect(listener).not.toHaveBeenCalled();
  });

  it('reconnects after the stream ends and reports only the subscribed containers that are missing or stopped', async() => {
    const { source, state, gone, clock } = setup(running('a', 'b', 'c'));
    const a = gone('a'); const b = gone('b'); const c = gone('c');
    await flush();
    state.list.mockResolvedValue([{ Names: '/a', State: 'running' }, { Names: 'b', State: 'exited', Status: 'Exited (1)' }]);
    source.last.onEnd('exited 1');
    await flush();
    expect(a.listener).not.toHaveBeenCalled(); // nothing is reported by the broken stream alone
    expect(b.listener).not.toHaveBeenCalled();
    clock.advance(1_000);
    await flush();
    expect(source.opened).toHaveLength(2);
    expect(a.listener).not.toHaveBeenCalled();
    expect(b.listener).toHaveBeenCalledOnce();
    expect(b.listener.mock.calls[0][0]).toMatchObject({ source: 'reconcile', status: 'exited', missing: false });
    expect(c.listener).toHaveBeenCalledOnce();
    expect(c.listener.mock.calls[0][0]).toMatchObject({ source: 'reconcile', missing: true });
  });

  it('never aborts when the container list fails; it schedules a reconnect', async() => {
    const { source, state, gone, clock } = setup();
    state.list.mockRejectedValueOnce(new Error('docker down'));
    const { listener } = gone('a');
    await flush();
    expect(listener).not.toHaveBeenCalled();
    expect(source.opened[0].stopped).toBe(true);
    expect(clock.pending).toBe(1);
    state.list.mockResolvedValue(running('a'));
    clock.advance(1_000);
    await flush();
    expect(source.opened).toHaveLength(2);
    expect(listener).not.toHaveBeenCalled();
  });

  it('checks a container that died before it was subscribed (start/subscribe race), unless it started again', async() => {
    const { source, state, gone } = setup(running('other'));
    gone('other');
    await flush();
    source.last.onLine(event('die', 'late'));
    const late = gone('late');
    await flush();
    expect(state.inspect).toHaveBeenCalledWith('late');
    expect(late.listener).toHaveBeenCalledOnce();
    expect(late.listener.mock.calls[0][0]).toMatchObject({ source: 'start-race' });

    state.inspect.mockClear();
    source.last.onLine(event('die', 'again'));
    source.last.onLine(event('start', 'again'));
    const again = gone('again');
    await flush();
    expect(state.inspect).not.toHaveBeenCalled();
    expect(again.listener).not.toHaveBeenCalled();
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

  it('doubles the reconnect delay up to 30 s and resets it only after a connection stayed up 30 s', async() => {
    const { source, gone, clock } = setup(running('a'));
    gone('a');
    await flush();
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      source.last.onEnd('dropped');
      delays.push(clock.nextDelay);
      clock.advance(clock.nextDelay);
      await flush();
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);

    clock.advance(30_000); // this connection stays up long enough
    source.last.onEnd('dropped after a long run');
    expect(clock.nextDelay).toBe(1_000);
    clock.advance(1_000);
    await flush();
    clock.advance(29_999); // too short to count as healthy
    source.last.onEnd('dropped quickly');
    expect(clock.nextDelay).toBe(2_000);
  });
});

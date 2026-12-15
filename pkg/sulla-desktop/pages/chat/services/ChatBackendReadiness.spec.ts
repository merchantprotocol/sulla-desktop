// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: Jonathon sees the chat he had open as soon as Sulla starts (2026-12-15); while the
//        backend is still booting the chat says so ("Sulla is starting…") instead of failing sends.
// Catches: the strip flashing on an already-running app, the strip never clearing, a backend
//          restart not re-showing it, a locked vault shown as an ordinary boot, and leaked pollers.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { on: vi.fn(), removeListener: vi.fn(), invoke: vi.fn(), sendSync: vi.fn() } }));

import { ChatBackendReadiness } from './ChatBackendReadiness';

type Listener = (...args: any[]) => void;

/** Main-process double: answers the two sync readiness probes and delivers pushed events. */
class FakeMainIpc {
  k8sState: unknown = 'STARTING';
  lifecycleReady = false;
  syncThrows = false;
  snapshot: unknown = { services: [] };
  invokeRejects = false;
  readonly listeners = new Map<string, Set<Listener>>();
  readonly invoke = vi.fn(async(channel: string) => {
    if (this.invokeRejects) throw new Error('no handler');

    return channel === 'startup-progress' ? this.snapshot : undefined;
  });

  sendSync(channel: string): unknown {
    if (this.syncThrows) throw new Error('main not answering');
    if (channel === 'k8s-state') return this.k8sState;
    if (channel === 'lifecycle:status') return { ready: this.lifecycleReady, shuttingDown: false };

    return undefined;
  }

  on(channel: string, listener: Listener): void {
    if (!this.listeners.has(channel)) this.listeners.set(channel, new Set());
    this.listeners.get(channel)!.add(listener);
  }

  removeListener(channel: string, listener: Listener): void { this.listeners.get(channel)?.delete(listener); }
  emit(channel: string, ...args: unknown[]): void { this.listeners.get(channel)?.forEach(listener => listener({}, ...args)); }
  listenerCount(): number { return [...this.listeners.values()].reduce((total, set) => total + set.size, 0); }
  up(): void { this.k8sState = 'STARTED'; this.lifecycleReady = true; }
}

/** Interval seam the test advances by hand. */
class FakeIntervals {
  private nextId = 1;
  readonly active = new Map<number, { handler: () => void; ms: number }>();
  readonly setInterval = (handler: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.active.set(id, { handler, ms });

    return id;
  };

  readonly clearInterval = (handle: unknown): void => { this.active.delete(handle as number); };
  tick(): void { [...this.active.values()].forEach(({ handler }) => handler()); }
}

const waitingOnUnlock = { services: [{ name: 'vault', label: 'Vault', status: 'waiting-on-unlock', since: 0, attempts: 0 }] };

describe('ChatBackendReadiness', () => {
  let ipc: FakeMainIpc;
  let intervals: FakeIntervals;
  const create = () => new ChatBackendReadiness(ipc, intervals);

  beforeEach(() => {
    ipc = new FakeMainIpc();
    intervals = new FakeIntervals();
  });

  it('is ready at construction when the app is already running: no strip, no polling', () => {
    // risk: the strip flashes over the restored chat on every launch of a running app
    ipc.up();
    const readiness = create();

    expect(readiness.ready.value).toBe(true);
    expect(readiness.reason.value).toBeNull();
    expect(readiness.message.value).toBe('');
    expect(intervals.active.size).toBe(0);
    expect(ipc.invoke).not.toHaveBeenCalled();
  });

  it.each([
    ['STARTED', true, true],
    ['DISABLED', true, true],
    ['STARTED', false, false],
    ['STARTING', true, false],
    [undefined, true, false],
  ])('k8s %s + lifecycle ready=%s → ready %s', (state, lifecycleReady, expected) => {
    // risk: sends allowed before both the backend and the lifecycle manager are up
    ipc.k8sState = state;
    ipc.lifecycleReady = lifecycleReady;

    expect(create().ready.value).toBe(expected);
  });

  it('polls every 500 ms while starting and clears the strip once lifecycle and k8s are ready', () => {
    // risk: the chat stays stuck on "starting" after the backend comes up
    const readiness = create();
    expect(readiness.reason.value).toBe('starting');
    expect(readiness.message.value).toBe(ChatBackendReadiness.messageFor('starting'));
    expect([...intervals.active.values()].map(timer => timer.ms)).toEqual([ChatBackendReadiness.POLL_MS]);

    ipc.k8sState = 'STARTED';
    intervals.tick();
    expect(readiness.ready.value).toBe(false);

    ipc.lifecycleReady = true;
    intervals.tick();
    expect(readiness.ready.value).toBe(true);
    expect(readiness.message.value).toBe('');
    expect(intervals.active.size).toBe(0);
  });

  it('treats a sendSync that throws as not ready, then recovers', () => {
    // risk: a renderer that loads before main's handlers exist crashes or wrongly unlocks Send
    ipc.up();
    ipc.syncThrows = true;
    const readiness = create();
    expect(readiness.ready.value).toBe(false);
    intervals.tick();
    expect(readiness.ready.value).toBe(false);

    ipc.syncThrows = false;
    intervals.tick();
    expect(readiness.ready.value).toBe(true);
  });

  it('checks immediately when k8s-check-state reports a ready state', () => {
    // risk: up to a 500 ms extra wait on every launch
    const readiness = create();
    ipc.up();
    ipc.emit('k8s-check-state', 'STARTED');

    expect(readiness.ready.value).toBe(true);
    expect(intervals.active.size).toBe(0);
  });

  it.each(['STARTING', 'STOPPING'])('re-arms on k8s-check-state %s and clears again when back up', state => {
    // risk: Send stays enabled while the backend restarts and messages are lost
    ipc.up();
    const readiness = create();
    ipc.k8sState = state;
    ipc.emit('k8s-check-state', state);
    expect(readiness.ready.value).toBe(false);
    expect(readiness.reason.value).toBe('starting');
    expect(intervals.active.size).toBe(1);

    ipc.emit('k8s-check-state', state);
    expect(intervals.active.size).toBe(1);

    ipc.up();
    intervals.tick();
    expect(readiness.ready.value).toBe(true);
    expect(intervals.active.size).toBe(0);
  });

  it('re-arms when main restarts', () => {
    // risk: a main-process restart leaves Send enabled against a dead backend
    ipc.up();
    const readiness = create();
    ipc.k8sState = 'STARTING';
    ipc.emit('sulla-main-started');

    expect(readiness.ready.value).toBe(false);
    expect(intervals.active.size).toBe(1);
  });

  it('shows the vault reason from the startup snapshot and from pushed progress, and clears it on ready', async() => {
    // risk: a locked vault looks like an endless boot, so Jonathon never knows to unlock it
    ipc.snapshot = waitingOnUnlock;
    const readiness = create();
    expect(ipc.invoke).toHaveBeenCalledWith('startup-progress');
    await vi.waitFor(() => expect(readiness.reason.value).toBe('vault'));
    expect(readiness.message.value).toBe(ChatBackendReadiness.messageFor('vault'));

    ipc.emit('startup-progress', { services: [] });
    expect(readiness.reason.value).toBe('starting');
    ipc.emit('startup-progress', waitingOnUnlock);
    expect(readiness.reason.value).toBe('vault');

    ipc.up();
    intervals.tick();
    expect(readiness.reason.value).toBeNull();
    expect(readiness.message.value).toBe('');

    // A later restart is an ordinary boot, not a stale vault wait.
    ipc.k8sState = 'STARTING';
    ipc.emit('k8s-check-state', 'STARTING');
    expect(readiness.reason.value).toBe('starting');
  });

  it('ignores startup snapshots while ready', () => {
    // risk: a stale vault snapshot re-shows the strip over a working chat
    ipc.up();
    const readiness = create();
    ipc.emit('startup-progress', waitingOnUnlock);

    expect(readiness.reason.value).toBeNull();
  });

  it('survives startup-progress invoke rejecting', async() => {
    // risk: an unhandled rejection in the chat renderer at launch
    ipc.invokeRejects = true;
    const readiness = create();
    await Promise.resolve();
    await Promise.resolve();

    expect(readiness.reason.value).toBe('starting');
  });

  it('dispose removes every listener and the poller, ignores later events, and is idempotent', () => {
    // risk: closed chat tabs keep polling main every 500 ms forever
    const readiness = create();
    expect(ipc.listenerCount()).toBe(3);
    readiness.dispose();
    readiness.dispose();

    expect(ipc.listenerCount()).toBe(0);
    expect(intervals.active.size).toBe(0);
    ipc.up();
    ipc.emit('k8s-check-state', 'STARTED');
    expect(readiness.ready.value).toBe(false);
  });
});

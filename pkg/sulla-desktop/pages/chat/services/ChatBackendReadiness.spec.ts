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

/**
 * Main-process double. The chat tab host is a WebContentsView, and main's window.send only
 * reaches BrowserWindows, so in the real app the chat gets no pushed k8s-check-state or
 * startup-progress events: the 2 s invoke('startup-progress') poll is what it relies on.
 */
class FakeMainIpc {
  k8sState: unknown = 'STARTING';
  lifecycleReady = false;
  syncThrows = false;
  snapshot: Record<string, unknown> | undefined = FakeMainIpc.snapshotOf();
  invokeRejects = false;
  /** When set, invoke('startup-progress') stays pending until release() is called. */
  private held: (() => void)[] | null = null;
  readonly listeners = new Map<string, Set<Listener>>();
  readonly invoke = vi.fn(async(channel: string) => {
    if (this.held) await new Promise<void>(resolve => this.held!.push(resolve));
    if (this.invokeRejects) throw new Error('no handler');

    return channel === 'startup-progress' ? this.snapshot : undefined;
  });

  readonly sendSync = vi.fn((channel: string): unknown => {
    if (this.syncThrows) throw new Error('main not answering');
    if (channel === 'k8s-state') return this.k8sState;
    if (channel === 'lifecycle:status') return { ready: this.lifecycleReady, shuttingDown: false };

    return undefined;
  });

  static snapshotOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { ready: false, error: null, failures: [], services: [], ...overrides };
  }

  hold(): void { this.held = []; }
  release(): void { const held = this.held ?? []; this.held = null; held.forEach(resolve => resolve()); }

  on(channel: string, listener: Listener): void {
    if (!this.listeners.has(channel)) this.listeners.set(channel, new Set());
    this.listeners.get(channel)!.add(listener);
  }

  removeListener(channel: string, listener: Listener): void { this.listeners.get(channel)?.delete(listener); }
  emit(channel: string, ...args: unknown[]): void { this.listeners.get(channel)?.forEach(listener => listener({}, ...args)); }
  listenerCount(): number { return [...this.listeners.values()].reduce((total, set) => total + set.size, 0); }
  /** Backend and lifecycle are up, and the startup snapshot says so. */
  up(): void { this.k8sState = 'STARTED'; this.lifecycleReady = true; this.snapshot = FakeMainIpc.snapshotOf({ ready: true }); }
  snapshotInvokes(): number { return this.invoke.mock.calls.filter(([channel]) => channel === 'startup-progress').length; }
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

/** Lets the async invoke('startup-progress') chain (then/catch/finally) settle. */
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));

const waitingOnUnlock = FakeMainIpc.snapshotOf({ services: [{ name: 'vault', label: 'Vault', status: 'waiting-on-unlock', since: 0, attempts: 0 }] });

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

  // S4 (review #3966): a sync poll every 500 ms blocked the chat renderer on main during boot.
  it('polls every 2000 ms with an async invoke, never sendSync, while the snapshot is not ready', async() => {
    // risk: the chat renderer freezes on sendSync while main is busy booting
    const readiness = create();
    await settle();
    expect(ChatBackendReadiness.POLL_MS).toBe(2000);
    expect([...intervals.active.values()].map(timer => timer.ms)).toEqual([2000]);
    const syncCallsAfterConstruction = ipc.sendSync.mock.calls.length;
    expect(syncCallsAfterConstruction).toBe(2); // the one construction check (k8s-state + lifecycle:status)

    for (let i = 0; i < 3; i++) {
      intervals.tick();
      await settle();
    }

    expect(ipc.snapshotInvokes()).toBe(4); // construction + 3 ticks
    expect(ipc.sendSync.mock.calls.length).toBe(syncCallsAfterConstruction);
    expect(readiness.ready.value).toBe(false);
    expect(readiness.reason.value).toBe('starting');
  });

  it('clears the strip only after a ready snapshot arrives and the sync check confirms it', async() => {
    // risk: the chat stays stuck on "starting" after the backend comes up, or unlocks Send early
    const readiness = create();
    await settle();
    expect(readiness.reason.value).toBe('starting');
    expect(readiness.message.value).toBe(ChatBackendReadiness.messageFor('starting'));

    // Snapshot says ready but the sync pair disagrees (k8s still STARTING): stay held.
    ipc.snapshot = FakeMainIpc.snapshotOf({ ready: true });
    ipc.sendSync.mockClear();
    intervals.tick();
    await settle();
    expect(ipc.sendSync).toHaveBeenCalledWith('k8s-state');
    expect(readiness.ready.value).toBe(false);
    expect(intervals.active.size).toBe(1);

    ipc.up();
    intervals.tick();
    await settle();
    expect(readiness.ready.value).toBe(true);
    expect(readiness.message.value).toBe('');
    expect(intervals.active.size).toBe(0);

    const invokes = ipc.snapshotInvokes();
    intervals.tick();
    await settle();
    expect(ipc.snapshotInvokes()).toBe(invokes);
  });

  it('never overlaps snapshot requests while one is still in flight', async() => {
    // risk: a slow main gets a pile of queued startup-progress requests from every chat tab
    ipc.hold();
    create();
    intervals.tick();
    intervals.tick();
    intervals.tick();
    expect(ipc.snapshotInvokes()).toBe(1);

    ipc.release();
    await settle();
    intervals.tick();
    expect(ipc.snapshotInvokes()).toBe(2);
    ipc.release();
    await settle();
  });

  it('falls back to the sync check when invoke rejects (main without the startup-progress handler)', async() => {
    // risk: an older main without the handler leaves the chat held forever
    ipc.invokeRejects = true;
    const readiness = create();
    await settle();
    expect(readiness.reason.value).toBe('starting');

    ipc.k8sState = 'STARTED';
    ipc.lifecycleReady = true;
    ipc.sendSync.mockClear();
    intervals.tick();
    await settle();

    expect(ipc.sendSync).toHaveBeenCalledWith('lifecycle:status');
    expect(readiness.ready.value).toBe(true);
    expect(intervals.active.size).toBe(0);
  });

  it('treats a sendSync that throws as not ready, then recovers', async() => {
    // risk: a renderer that loads before main's handlers exist crashes or wrongly unlocks Send
    ipc.up();
    ipc.syncThrows = true;
    const readiness = create();
    await settle();
    expect(readiness.ready.value).toBe(false);
    intervals.tick();
    await settle();
    expect(readiness.ready.value).toBe(false);

    ipc.syncThrows = false;
    intervals.tick();
    await settle();
    expect(readiness.ready.value).toBe(true);
  });

  it('checks immediately when k8s-check-state reports a ready state', () => {
    // risk: up to a 2 s extra wait on every launch (shell-hosted chat that does get pushes)
    const readiness = create();
    ipc.up();
    ipc.emit('k8s-check-state', 'STARTED');

    expect(readiness.ready.value).toBe(true);
    expect(intervals.active.size).toBe(0);
  });

  it.each(['STARTING', 'STOPPING'])('re-arms on k8s-check-state %s and clears again when back up', async state => {
    // risk: Send stays enabled while the backend restarts and messages are lost
    ipc.up();
    const readiness = create();
    ipc.k8sState = state;
    ipc.snapshot = FakeMainIpc.snapshotOf();
    ipc.emit('k8s-check-state', state);
    expect(readiness.ready.value).toBe(false);
    expect(readiness.reason.value).toBe('starting');
    expect(intervals.active.size).toBe(1);

    ipc.emit('k8s-check-state', state);
    expect(intervals.active.size).toBe(1);

    ipc.up();
    intervals.tick();
    await settle();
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

  it('shows the vault reason from the polled snapshot and clears it on ready', async() => {
    // risk: a locked vault looks like an endless boot, so Jonathon never knows to unlock it
    ipc.snapshot = waitingOnUnlock;
    const readiness = create();
    expect(ipc.invoke).toHaveBeenCalledWith('startup-progress');
    await settle();
    expect(readiness.reason.value).toBe('vault');
    expect(readiness.message.value).toBe(ChatBackendReadiness.messageFor('vault'));

    ipc.snapshot = FakeMainIpc.snapshotOf();
    intervals.tick();
    await settle();
    expect(readiness.reason.value).toBe('starting');
    ipc.snapshot = waitingOnUnlock;
    intervals.tick();
    await settle();
    expect(readiness.reason.value).toBe('vault');

    ipc.up();
    intervals.tick();
    await settle();
    expect(readiness.reason.value).toBeNull();
    expect(readiness.message.value).toBe('');

    // A later restart is an ordinary boot, not a stale vault wait.
    ipc.k8sState = 'STARTING';
    ipc.emit('k8s-check-state', 'STARTING');
    expect(readiness.reason.value).toBe('starting');
  });

  it('a pushed startup-progress snapshot (shell-hosted chat) is applied the same way', () => {
    // risk: the two delivery paths disagree on the reason shown
    const readiness = create();
    ipc.emit('startup-progress', waitingOnUnlock);
    expect(readiness.reason.value).toBe('vault');
    ipc.emit('startup-progress', FakeMainIpc.snapshotOf());
    expect(readiness.reason.value).toBe('starting');
  });

  it('ignores startup snapshots while ready', () => {
    // risk: a stale vault snapshot re-shows the strip over a working chat
    ipc.up();
    const readiness = create();
    ipc.emit('startup-progress', waitingOnUnlock);

    expect(readiness.reason.value).toBeNull();
  });

  describe("M2 (review #3966): startup failures show in the chat as 'failed'", () => {
    it('a snapshot error gives reason failed with the error as the message and the restart hint', async() => {
      // risk: startup failed but the restored chat (covering the startup panel) says "starting" forever
      ipc.snapshot = FakeMainIpc.snapshotOf({ error: 'Sulla could not start its virtual machine.' });
      const readiness = create();
      await settle();

      expect(readiness.reason.value).toBe('failed');
      expect(readiness.message.value).toBe('Sulla could not start its virtual machine.');
      expect(readiness.hint.value).toBe('Restarting Sulla runs startup again. The logs have the details.');
      expect(readiness.ready.value).toBe(false);
    });

    it('failures only give the panel title plus "Label: message" lines and the keeps-starting hint', async() => {
      // risk: a failed service is invisible from the chat
      ipc.snapshot = FakeMainIpc.snapshotOf({ failures: [
        { key: 'service:vault', label: 'Vault', message: 'Exited with code 1.' },
        { key: 'service:files', label: 'Files', message: 'Timed out.' },
      ] });
      const readiness = create();
      await settle();

      expect(readiness.reason.value).toBe('failed');
      expect(readiness.message.value).toBe('Some parts did not start. Vault: Exited with code 1. Files: Timed out.');
      expect(readiness.failure.value?.details).toEqual(['Vault: Exited with code 1.', 'Files: Timed out.']);
      expect(readiness.hint.value).toBe('Sulla keeps starting without them. Restarting Sulla tries them again.');
    });

    it('a k8s-check-state ERROR gives failed with the backend-error wording', () => {
      // risk: a backend crash during boot reads as an ordinary "starting"
      const readiness = create();
      ipc.emit('k8s-check-state', 'ERROR');

      expect(readiness.reason.value).toBe('failed');
      expect(readiness.message.value).toBe(ChatBackendReadiness.BACKEND_ERROR);
      expect(readiness.hint.value).toBe('Restarting Sulla runs startup again. The logs have the details.');
    });

    it('a k8s ERROR does not overwrite a more specific snapshot error', async() => {
      // risk: the useful failure text is replaced by a generic one
      ipc.snapshot = FakeMainIpc.snapshotOf({ error: 'Disk full.' });
      const readiness = create();
      await settle();
      ipc.emit('k8s-check-state', 'ERROR');

      expect(readiness.message.value).toBe('Disk full.');
    });

    it('failed outranks vault', async() => {
      // risk: "Waiting for the vault" hides that startup actually failed
      ipc.snapshot = FakeMainIpc.snapshotOf({ ...waitingOnUnlock, error: 'Vault crashed.' });
      const readiness = create();
      await settle();

      expect(readiness.reason.value).toBe('failed');
      expect(readiness.message.value).toBe('Vault crashed.');
    });

    it.each([
      ['k8s-check-state STARTING', (fake: FakeMainIpc) => fake.emit('k8s-check-state', 'STARTING')],
      ['sulla-main-started', (fake: FakeMainIpc) => fake.emit('sulla-main-started')],
    ])('%s clears failed back to starting', (_label, restart) => {
      // risk: a restart after a failure keeps showing the old error
      const readiness = create();
      ipc.emit('k8s-check-state', 'ERROR');
      expect(readiness.reason.value).toBe('failed');

      restart(ipc);

      expect(readiness.reason.value).toBe('starting');
      expect(readiness.hint.value).toBe('');
    });

    it('ready clears failed, the message and the hint', async() => {
      // risk: the error strip stays over a chat that now works
      ipc.snapshot = FakeMainIpc.snapshotOf({ error: 'Transient.' });
      const readiness = create();
      await settle();
      expect(readiness.reason.value).toBe('failed');

      ipc.up();
      intervals.tick();
      await settle();

      expect(readiness.reason.value).toBeNull();
      expect(readiness.failure.value).toBeNull();
      expect(readiness.message.value).toBe('');
      expect(readiness.hint.value).toBe('');
    });

    it('the hint is empty for starting and vault', async() => {
      // risk: a restart hint shown during a normal boot alarms the user
      const readiness = create();
      await settle();
      expect(readiness.hint.value).toBe('');
      ipc.snapshot = waitingOnUnlock;
      intervals.tick();
      await settle();
      expect(readiness.reason.value).toBe('vault');
      expect(readiness.hint.value).toBe('');
    });
  });

  it('survives startup-progress invoke rejecting', async() => {
    // risk: an unhandled rejection in the chat renderer at launch
    ipc.invokeRejects = true;
    const readiness = create();
    await settle();

    expect(readiness.reason.value).toBe('starting');
  });

  it('dispose removes every listener and the poller, ignores later events, and is idempotent', () => {
    // risk: closed chat tabs keep polling main every 2 s forever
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

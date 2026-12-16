// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: Jonathon sees the chat he had open as soon as Sulla starts (2026-12-15), and the
// vault unlock prompt is never hidden under a blank native view.
// Catches: the shell withholding the tab reveal until backends are ready (the 663802c6 cause),
// a double reveal, a reveal during shutdown, or a vault prompt the native tab view covers.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SHELL_OVERLAY_RAISE_DELAY_MS, ShellTabRevealGate } from './ShellTabRevealGate';

class IpcFixture {
  readonly invoke = vi.fn((_channel: string, ..._args: unknown[]) => Promise.resolve());

  calls(channel: string): unknown[][] {
    return this.invoke.mock.calls.filter(([name]) => name === channel).map(([, ...args]) => args);
  }

  channels(): string[] {
    return this.invoke.mock.calls.map(([name, ...args]) => args.length ? `${ name }:${ args.join(',') }` : name);
  }
}

class GateFixture {
  readonly ipc = new IpcFixture();
  readonly log = { warn: vi.fn() };
  readonly timers = {
    setTimeout:   (callback: () => void, delayMs: number) => globalThis.setTimeout(callback, delayMs),
    clearTimeout: (handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  };

  readonly gate = new ShellTabRevealGate(this.ipc, this.log, this.timers);
}

const CHROME_READY = 'internal-tab-view:chrome-ready';
const SHELL_OVERLAY = 'internal-tab-view:shell-overlay';
const state = (overrides: Partial<{ painted: boolean; shuttingDown: boolean; vaultUnlockVisible: boolean }> = {}) => ({
  painted: true, shuttingDown: false, vaultUnlockVisible: false, ...overrides,
});

describe('ShellTabRevealGate', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('reveals tabs on first paint with no backend input at all, exactly once', () => {
    // risk: restored chat blank until backends are ready (+21.5 s on Jonathon's Mac)
    const { ipc, gate } = new GateFixture();

    gate.update(state({ painted: false }));
    expect(ipc.invoke).not.toHaveBeenCalled();

    gate.update(state());
    gate.update(state());
    vi.advanceTimersByTime(10_000);
    gate.update(state());

    // The reveal always states the overlay first (false here), then chrome-ready: 2 invokes.
    expect(ipc.channels()).toEqual([`${ SHELL_OVERLAY }:false`, CHROME_READY]);
  });

  it('never reveals while shutting down', () => {
    // risk: native views reattach over the shutdown screen
    const { ipc, gate } = new GateFixture();

    gate.update(state({ painted: false, shuttingDown: true }));
    gate.update(state({ shuttingDown: true }));
    gate.update(state({ shuttingDown: true, vaultUnlockVisible: true }));
    vi.advanceTimersByTime(10_000);

    expect(ipc.calls(CHROME_READY)).toEqual([]);
  });

  it('raises the overlay before revealing when the vault prompt is already up at first paint', () => {
    // risk: vault unlock prompt covered by the restored chat's native view
    const { ipc, gate } = new GateFixture();

    gate.update(state({ vaultUnlockVisible: true }));

    expect(ipc.channels()).toEqual([`${ SHELL_OVERLAY }:true`, CHROME_READY]);
  });

  it('ignores a short vault blip after reveal (launch-time "waiting on unlock" ~0.1 s)', () => {
    // risk: the chat blanks at launch for the vault's self-unlock blip
    const { ipc, gate } = new GateFixture();
    gate.update(state());

    gate.update(state({ vaultUnlockVisible: true }));
    vi.advanceTimersByTime(100);
    gate.update(state({ vaultUnlockVisible: false }));
    vi.advanceTimersByTime(10_000);

    // Only the reveal's own overlay=false; the blip never raises it.
    expect(ipc.calls(SHELL_OVERLAY)).toEqual([[false]]);
  });

  it('raises the overlay once the vault prompt has stayed up for the raise delay, and lowers it at once when it closes', () => {
    // risk: vault prompt hidden under the chat, or chat never returns after unlock
    const { ipc, gate } = new GateFixture();
    gate.update(state());

    gate.update(state({ vaultUnlockVisible: true }));
    vi.advanceTimersByTime(SHELL_OVERLAY_RAISE_DELAY_MS - 1);
    gate.update(state({ vaultUnlockVisible: true }));
    expect(ipc.calls(SHELL_OVERLAY)).toEqual([[false]]);
    vi.advanceTimersByTime(1);
    expect(ipc.calls(SHELL_OVERLAY)).toEqual([[false], [true]]);

    gate.update(state({ vaultUnlockVisible: true }));
    gate.update(state({ vaultUnlockVisible: false }));
    gate.update(state({ vaultUnlockVisible: false }));

    expect(ipc.calls(SHELL_OVERLAY)).toEqual([[false], [true], [false]]);
    expect(ipc.calls(CHROME_READY)).toEqual([[]]);
  });

  // M1 (review #3965): main can still hold a raised overlay from the shell document that
  // reloaded; the fresh shell must clear it before chrome-ready or the chat never reattaches.
  it('a fresh gate after a shell reload sends shell-overlay(false) before chrome-ready', () => {
    // risk: chat stays detached (blank) after Cmd+R or a crash with the vault overlay up
    const beforeReload = new GateFixture();
    beforeReload.gate.update(state());
    beforeReload.gate.update(state({ vaultUnlockVisible: true }));
    vi.advanceTimersByTime(SHELL_OVERLAY_RAISE_DELAY_MS);
    expect(beforeReload.ipc.calls(SHELL_OVERLAY).at(-1)).toEqual([true]);

    const { ipc, gate } = new GateFixture();
    gate.update(state({ painted: false }));
    expect(ipc.invoke).not.toHaveBeenCalled();
    gate.update(state());

    expect(ipc.channels()).toEqual([`${ SHELL_OVERLAY }:false`, CHROME_READY]);
    expect(ipc.invoke.mock.invocationCallOrder[0]).toBeLessThan(ipc.invoke.mock.invocationCallOrder[1]);
  });

  it('uses the decided 400 ms raise delay', () => {
    // risk: delay drifts long enough to leave the unlock prompt covered
    expect(SHELL_OVERLAY_RAISE_DELAY_MS).toBe(400);
  });

  it('does not send overlay changes before the reveal, then sends only the current value at reveal', () => {
    // risk: pre-paint vault flicker sends stale overlay state to main
    const { ipc, gate } = new GateFixture();

    gate.update(state({ painted: false, vaultUnlockVisible: true }));
    gate.update(state({ painted: false, vaultUnlockVisible: false }));
    vi.advanceTimersByTime(10_000);
    expect(ipc.invoke).not.toHaveBeenCalled();

    gate.update(state());
    expect(ipc.channels()).toEqual([`${ SHELL_OVERLAY }:false`, CHROME_READY]);
  });

  it('raises the overlay immediately when shutdown starts after reveal, even with a vault raise pending', () => {
    // risk: native chat views stay on top of the shutdown screen
    const { ipc, gate } = new GateFixture();
    gate.update(state());
    gate.update(state({ vaultUnlockVisible: true }));

    gate.update(state({ vaultUnlockVisible: true, shuttingDown: true }));
    expect(ipc.calls(SHELL_OVERLAY)).toEqual([[false], [true]]);

    vi.advanceTimersByTime(10_000);
    expect(ipc.calls(SHELL_OVERLAY)).toEqual([[false], [true]]);
  });

  it('dispose cancels a pending raise', () => {
    // risk: an unmounted shell still detaches tab views later
    const { ipc, gate } = new GateFixture();
    gate.update(state());
    gate.update(state({ vaultUnlockVisible: true }));

    gate.dispose();
    vi.advanceTimersByTime(10_000);

    expect(ipc.calls(SHELL_OVERLAY)).toEqual([[false]]);
  });

  it('logs a rejected or throwing IPC call instead of leaking it', async() => {
    // risk: a failed reveal crashes the shell renderer's watcher
    const { ipc, log, gate } = new GateFixture();
    ipc.invoke.mockImplementationOnce(() => Promise.reject(new Error('main not ready')));
    ipc.invoke.mockImplementationOnce(() => { throw new Error('ipc gone'); });

    expect(() => gate.update(state({ vaultUnlockVisible: true }))).not.toThrow();
    await vi.runAllTimersAsync();

    expect(ipc.calls(CHROME_READY)).toEqual([[]]);
    expect(log.warn).toHaveBeenCalledTimes(2);
  });
});

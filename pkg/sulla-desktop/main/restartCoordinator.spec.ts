// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const restartHarness = vi.hoisted(() => ({ quit: vi.fn() }));

vi.mock('electron', () => ({
  app: restartHarness,
  default: { app: restartHarness },
}));
vi.mock('@pkg/main/mainEvents', () => ({ default: { emit: vi.fn() } }));
vi.mock('@pkg/main/restartMarker', () => ({ writeRestartMarker: vi.fn() }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));

describe('update restart intent', () => {
  beforeEach(() => {
    vi.resetModules();
    restartHarness.quit.mockReset();
  });

  // risk: update handoff — the first-run quit confirmation must not hold a requested update restart.
  it('records update intent before Electron begins the cancellable quit path', async() => {
    const restart = await import('./restartCoordinator');
    let intentAtQuit = false;
    const firstRunHold = vi.fn(() => true);

    expect(restart.shouldHoldQuitForFirstRun(firstRunHold)).toBe(true);
    expect(firstRunHold).toHaveBeenCalledOnce();
    firstRunHold.mockClear();
    restartHarness.quit.mockImplementation(() => {
      intentAtQuit = restart.isRestartRequested();
      expect(restart.shouldHoldQuitForFirstRun(firstRunHold)).toBe(false);
    });

    expect(restart.requestUpdateRestart(vi.fn(), false)).toBe(true);

    expect(restartHarness.quit).toHaveBeenCalledOnce();
    expect(intentAtQuit).toBe(true);
    expect(firstRunHold).not.toHaveBeenCalled();
    expect(restart.restartKind()).toBe('update');
  });
});

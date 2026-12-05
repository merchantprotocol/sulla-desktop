// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const updaterHarness = vi.hoisted(() => ({
  instances: [] as Array<{ emit: (event: string, ...args: unknown[]) => boolean }>,
  checkForUpdates: vi.fn(),
}));
const timerHarness = vi.hoisted(() => ({
  entries: [] as Array<{ callback: () => unknown; delay: number; active: boolean }>,
}));

vi.mock('electron', () => {
  const app = { getVersion: () => '1.0.0', isPackaged: true };
  const ipcMain = { on: vi.fn(), handle: vi.fn() };

  return { default: { app, ipcMain } };
});

vi.mock('os', () => ({ default: { platform: () => 'linux' } }));

vi.mock('timers', () => ({
  default: {
    setTimeout: (callback: () => unknown, delay = 0) => {
      const timer = { callback, delay, active: true };

      timerHarness.entries.push(timer);
      return timer;
    },
    clearTimeout: (timer: { active: boolean }) => {
      timer.active = false;
    },
  },
}));

vi.mock('electron-updater', async() => {
  const { EventEmitter: NodeEventEmitter } = await import('node:events');

  class FakeUpdater extends NodeEventEmitter {
    autoDownload = false;
    autoInstallOnAppQuit = false;
    allowDowngrade = false;
    forceDevUpdateConfig = false;
    logger: unknown;

    constructor(_options: unknown) {
      super();
      updaterHarness.instances.push(this as unknown as { emit: (event: string, ...args: unknown[]) => boolean });
    }

    isUpdaterActive(): boolean {
      return true;
    }

    checkForUpdates(): Promise<unknown> {
      return updaterHarness.checkForUpdates();
    }
  }

  return { AppImageUpdater: FakeUpdater, MacUpdater: FakeUpdater };
});

vi.mock('electron-updater/out/ElectronAppAdapter', async() => {
  const path = await import('node:path');

  return {
    ElectronAppAdapter: class {
      appUpdateConfigPath = path.resolve(process.cwd(), 'dev-app-update.yml');
    },
  };
});

vi.mock('./UpdateManager', async() => {
  const { EventEmitter: NodeEventEmitter } = await import('node:events');

  return {
    updateEvents: new NodeEventEmitter(),
    updateManager: { setUpdaterEnabled: vi.fn() },
    supportUpdateApi: {},
  };
});

vi.mock('./channelState', () => ({
  readUpdateChannelState: () => ({ channel: 'lts' }),
  recordPendingUpdate: vi.fn(),
  recordUpdateFailure: vi.fn(() => ({ lastUpdateResult: undefined })),
}));

vi.mock('./macSelfInstall', () => ({
  launchMacInstaller: vi.fn(),
  stageMacUpdate: vi.fn(),
}));

vi.mock('@pkg/main/mainEvents', async() => {
  const { EventEmitter: NodeEventEmitter } = await import('node:events');

  return { default: new NodeEventEmitter() };
});

vi.mock('@pkg/main/restartCoordinator', () => ({
  isRestartRequested: () => false,
  requestUpdateRestart: vi.fn(),
}));

vi.mock('@pkg/utils/logging', () => ({
  default: { update: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() } },
}));

vi.mock('@pkg/window', () => ({ send: vi.fn() }));

const RETRY_INTERVAL_MS = 6 * 60 * 60 * 1000;

describe('updater retry control flow', () => {
  let setupUpdate: typeof import('./index').default | undefined;
  let reconfigureUpdater: typeof import('./index').reconfigureUpdater | undefined;

  beforeEach(async() => {
    vi.resetModules();
    updaterHarness.instances.length = 0;
    updaterHarness.checkForUpdates.mockReset().mockResolvedValue({ updateInfo: { version: '2.0.0' } });
    timerHarness.entries.length = 0;

    const updaterModule = await import('./index');

    setupUpdate = updaterModule.default;
    reconfigureUpdater = updaterModule.reconfigureUpdater;
  });

  afterEach(() => {
    reconfigureUpdater?.();
    vi.restoreAllMocks();
  });

  // risk: update availability — a temporary startup feed failure must leave a timed retry instead of silently disabling checks.
  it('schedules the next automatic check after the startup check rejects', async() => {
    updaterHarness.checkForUpdates.mockRejectedValueOnce(new Error('temporary feed failure'));

    await expect(setupUpdate!(true)).resolves.toBe(false);
    expect(updaterHarness.checkForUpdates).toHaveBeenCalledTimes(1);
    const [retryTimer] = timerHarness.entries.filter(timer => timer.active);

    expect(retryTimer?.delay).toBe(RETRY_INTERVAL_MS);
    expect(retryTimer).toBeDefined();
    retryTimer!.active = false;
    await retryTimer!.callback();

    expect(updaterHarness.checkForUpdates).toHaveBeenCalledTimes(2);
    const updater = updaterHarness.instances[0];

    expect(updater).toBeDefined();
    updater!.emit('download-progress', { percent: 25, bytesPerSecond: 100, transferred: 25, total: 100 });
    const nextTimer = timerHarness.entries.filter(timer => timer.active)[0];

    expect(nextTimer?.delay).toBe(RETRY_INTERVAL_MS);
    expect(nextTimer).toBeDefined();
    nextTimer!.active = false;
    await nextTimer!.callback();

    expect(updaterHarness.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(timerHarness.entries.filter(timer => timer.active)).toHaveLength(1);
  });

  // risk: update recovery — a failed in-progress download must not keep the updater in DOWNLOADING and suppress the next scheduled check.
  it('allows the scheduled check to retry after a download error', async() => {
    await expect(setupUpdate!(true)).resolves.toBe(false);
    const updater = updaterHarness.instances[0];

    expect(updaterHarness.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(updater).toBeDefined();
    updater!.emit('download-progress', { percent: 25, bytesPerSecond: 100, transferred: 25, total: 100 });
    updater!.emit('error', new Error('temporary download failure'));

    const [retryTimer] = timerHarness.entries.filter(timer => timer.active);

    expect(retryTimer?.delay).toBe(RETRY_INTERVAL_MS);
    expect(retryTimer).toBeDefined();
    retryTimer!.active = false;
    await retryTimer!.callback();

    expect(updaterHarness.checkForUpdates).toHaveBeenCalledTimes(2);
  });
});

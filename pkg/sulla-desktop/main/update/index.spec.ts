// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const updaterHarness = vi.hoisted(() => ({
  instances: [] as Array<{ emit: (event: string, ...args: unknown[]) => boolean }>,
  checkForUpdates: vi.fn(),
  resolveCheck: undefined as ((result: unknown) => void) | undefined,
  settingsEvents: undefined as { emit: (event: string, ...args: unknown[]) => boolean } | undefined,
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
  const emitter = new NodeEventEmitter();

  updaterHarness.settingsEvents = emitter as unknown as { emit: (event: string, ...args: unknown[]) => boolean };

  return { default: emitter };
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

// These tests exercise updater settings-event listeners directly, not the Electron IPC bridge.
describe('updater retry control flow', () => {
  let setupUpdate: typeof import('./index').default | undefined;
  let reconfigureUpdater: typeof import('./index').reconfigureUpdater | undefined;

  beforeEach(async() => {
    vi.resetModules();
    updaterHarness.instances.length = 0;
    updaterHarness.checkForUpdates.mockReset().mockResolvedValue({ updateInfo: { version: '2.0.0' } });
    updaterHarness.resolveCheck = undefined;
    updaterHarness.settingsEvents = undefined;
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
    await Promise.resolve();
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

  // risk: launch availability — startup setup must stay nonblocking when the feed check is unresolved.
  it('does not wait for the startup check promise', async() => {
    updaterHarness.checkForUpdates.mockImplementation(() => new Promise(resolve => {
      updaterHarness.resolveCheck = resolve;
    }));

    await expect(setupUpdate!(true)).resolves.toBe(false);
    expect(updaterHarness.resolveCheck).toBeDefined();
  });

  // risk: update reconfiguration — a stale failure must not overwrite UNCONFIGURED and block construction of the replacement updater.
  it('ignores a failed check from before updater reconfiguration', async() => {
    let rejectStaleCheck: ((error: Error) => void) | undefined;

    updaterHarness.checkForUpdates.mockImplementationOnce(() => new Promise((_, reject) => {
      rejectStaleCheck = reject;
    }));

    await expect(setupUpdate!(true)).resolves.toBe(false);
    expect(updaterHarness.instances).toHaveLength(1);

    reconfigureUpdater!();
    rejectStaleCheck!(new Error('stale feed failure'));
    await Promise.resolve();
    await Promise.resolve();

    expect(timerHarness.entries.filter(timer => timer.active)).toHaveLength(0);
    await expect(setupUpdate!(true)).resolves.toBe(false);

    expect(updaterHarness.instances).toHaveLength(2);
    expect(updaterHarness.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  // risk: updater recovery — a stale failure must not replace the replacement updater's timer or move its state out of CHECKED.
  it('does not let a stale rejection clobber a replacement updater after setup', async() => {
    let rejectStaleCheck: ((error: Error) => void) | undefined;

    updaterHarness.checkForUpdates.mockImplementationOnce(() => new Promise((_, reject) => {
      rejectStaleCheck = reject;
    }));

    await expect(setupUpdate!(true)).resolves.toBe(false);
    reconfigureUpdater!();
    updaterHarness.checkForUpdates.mockResolvedValueOnce({ updateInfo: { version: '3.0.0', nextUpdateTime: Date.now() + 60_000 } });

    await expect(setupUpdate!(true)).resolves.toBe(false);
    await Promise.resolve();

    const replacementUpdater = updaterHarness.instances[1];
    const [replacementTimer] = timerHarness.entries.filter(timer => timer.active);

    expect(replacementUpdater).toBeDefined();
    expect(replacementTimer?.delay).toBe(60_000);
    expect(replacementTimer).toBeDefined();

    rejectStaleCheck!(new Error('stale feed failure'));
    await Promise.resolve();
    await Promise.resolve();

    expect(timerHarness.entries.filter(timer => timer.active)).toEqual([replacementTimer]);
    expect(replacementTimer!.delay).toBe(60_000);

    replacementUpdater!.emit('download-progress', { percent: 25, bytesPerSecond: 100, transferred: 25, total: 100 });
    replacementTimer!.active = false;
    await replacementTimer!.callback();

    expect(updaterHarness.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(timerHarness.entries.filter(timer => timer.active)).toHaveLength(1);
  });

  // risk: update retry interval — stale update metadata must not alter the replacement updater's interval or timer.
  it('ignores stale check results when setting the replacement retry interval', async() => {
    let resolveStaleCheck: ((result: unknown) => void) | undefined;

    updaterHarness.checkForUpdates.mockImplementationOnce(() => new Promise(resolve => {
      resolveStaleCheck = resolve;
    }));

    await expect(setupUpdate!(true)).resolves.toBe(false);
    reconfigureUpdater!();
    updaterHarness.checkForUpdates.mockResolvedValueOnce({ updateInfo: { version: '3.0.0', nextUpdateTime: Date.now() + 60_000 } });

    await expect(setupUpdate!(true)).resolves.toBe(false);
    await Promise.resolve();

    const [replacementTimer] = timerHarness.entries.filter(timer => timer.active);

    expect(replacementTimer?.delay).toBe(60_000);
    expect(replacementTimer).toBeDefined();

    updaterHarness.checkForUpdates.mockRejectedValueOnce(new Error('replacement retry failure'));
    resolveStaleCheck!({ updateInfo: { version: '1.0.0', nextUpdateTime: Date.now() + 30 * 60_000 } });
    await Promise.resolve();
    await Promise.resolve();

    expect(timerHarness.entries.filter(timer => timer.active)).toEqual([replacementTimer]);
    expect(replacementTimer!.delay).toBe(60_000);

    replacementTimer!.active = false;
    await replacementTimer!.callback();

    const [nextTimer] = timerHarness.entries.filter(timer => timer.active);

    expect(updaterHarness.checkForUpdates).toHaveBeenCalledTimes(3);
    expect(nextTimer?.delay).toBe(60_000);
    expect(nextTimer).toBeDefined();
  });

  // risk: update lifecycle — an update/download event that races the initial check must not be overwritten by setup completion.
  it('keeps a download active when update events arrive before the startup check settles', async() => {
    updaterHarness.checkForUpdates.mockImplementation(() => {
      const updater = updaterHarness.instances[0];

      expect(updater).toBeDefined();
      updater!.emit('update-available', { version: '2.0.0' });
      updater!.emit('download-progress', { percent: 25, bytesPerSecond: 100, transferred: 25, total: 100 });

      return new Promise(resolve => {
        updaterHarness.resolveCheck = resolve;
      });
    });

    await expect(setupUpdate!(true)).resolves.toBe(false);

    expect(updaterHarness.resolveCheck).toBeDefined();
    updaterHarness.resolveCheck!({ updateInfo: { version: '2.0.0' } });
    await Promise.resolve();

    const [retryTimer] = timerHarness.entries.filter(timer => timer.active);

    expect(retryTimer).toBeDefined();
    retryTimer!.active = false;
    await retryTimer!.callback();

    expect(updaterHarness.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  // risk: update availability — disabled or inactive updater checks must not create an automatic retry timer.
  it('does not start or schedule automatic checks while disabled', async() => {
    await expect(setupUpdate!(false)).resolves.toBe(false);
    expect(updaterHarness.checkForUpdates).not.toHaveBeenCalled();
    expect(timerHarness.entries.filter(timer => timer.active)).toHaveLength(0);
  });

  // risk: disabled updater — a null check result must retain the existing no-timer behavior.
  it('does not schedule another check when the updater returns no result', async() => {
    updaterHarness.checkForUpdates.mockResolvedValueOnce(undefined);
    await expect(setupUpdate!(true)).resolves.toBe(false);
    expect(updaterHarness.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(timerHarness.entries.filter(timer => timer.active)).toHaveLength(0);
  });

  // risk: update configuration — a failed configuration must not start repeated checks when settings are toggled.
  it('does not retry a configuration failure through the settings-update listener', async() => {
    vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw new Error('temporary updater configuration failure');
    });

    await expect(setupUpdate!(true)).rejects.toThrow('temporary updater configuration failure');
    updaterHarness.settingsEvents!.emit('settings-update', { application: { updater: { enabled: false } } });
    updaterHarness.settingsEvents!.emit('settings-update', { application: { updater: { enabled: true } } });

    expect(updaterHarness.checkForUpdates).not.toHaveBeenCalled();
    expect(timerHarness.entries.filter(timer => timer.active)).toHaveLength(0);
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

  // risk: update availability — turning automatic updates off must not strand a startup failure in ERROR when the user re-enables checks.
  it('restarts checks through the settings-update handler after a failed check is disabled and re-enabled', async() => {
    updaterHarness.checkForUpdates.mockRejectedValueOnce(new Error('temporary feed failure'));

    await expect(setupUpdate!(true)).resolves.toBe(false);
    await Promise.resolve();
    expect(updaterHarness.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(timerHarness.entries.filter(timer => timer.active)).toHaveLength(1);

    updaterHarness.settingsEvents!.emit('settings-update', { application: { updater: { enabled: false } } });
    expect(timerHarness.entries.filter(timer => timer.active)).toHaveLength(0);

    updaterHarness.settingsEvents!.emit('settings-update', { application: { updater: { enabled: true } } });
    await Promise.resolve();

    expect(updaterHarness.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(timerHarness.entries.filter(timer => timer.active)).toHaveLength(1);
  });

  // risk: update recovery — disabling and re-enabling auto-checks after a download error must start the next check.
  it('restarts checks after a failed download is disabled and re-enabled', async() => {
    await expect(setupUpdate!(true)).resolves.toBe(false);
    const updater = updaterHarness.instances[0];

    expect(updater).toBeDefined();
    updater!.emit('download-progress', { percent: 25, bytesPerSecond: 100, transferred: 25, total: 100 });
    updater!.emit('error', new Error('temporary download failure'));
    updaterHarness.settingsEvents!.emit('settings-update', { application: { updater: { enabled: false } } });
    expect(timerHarness.entries.filter(timer => timer.active)).toHaveLength(0);

    updaterHarness.settingsEvents!.emit('settings-update', { application: { updater: { enabled: true } } });
    await Promise.resolve();

    expect(updaterHarness.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(timerHarness.entries.filter(timer => timer.active)).toHaveLength(1);
  });
});

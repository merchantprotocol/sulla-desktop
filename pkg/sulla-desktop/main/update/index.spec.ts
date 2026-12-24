// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const updaterHarness = vi.hoisted(() => ({
  instances: [] as Array<{ emit: (event: string, ...args: unknown[]) => boolean }>,
  options: [] as unknown[],
  currentVersion: '1.0.0',
  platform: 'linux',
  channelState: { channel: 'lts' as 'lts' | 'nightly', pinnedVersion: undefined as string | undefined },
  updaterEnabled: true,
  autoInstallEnabled: true,
  recordPendingUpdate: vi.fn(),
  requestUpdateRestart: vi.fn(),
  launchMacInstaller: vi.fn().mockResolvedValue(undefined),
  stageMacUpdate: vi.fn().mockResolvedValue({ appPath: '/Applications/Sulla Desktop.app', stagedAppPath: '/tmp/Sulla Desktop.app', stageDir: '/tmp/stage' }),
  checkForUpdates: vi.fn(),
  resolveCheck: undefined as ((result: unknown) => void) | undefined,
  settingsEvents: undefined as {
    emit: (event: string, ...args: unknown[]) => boolean;
    removeAllListeners: () => unknown;
  } | undefined,
}));
const timerHarness = vi.hoisted(() => ({
  entries: [] as Array<{ callback: () => unknown; delay: number; active: boolean }>,
}));

vi.mock('electron', () => {
  const app = { getVersion: () => updaterHarness.currentVersion, isPackaged: true };
  const ipcMain = { on: vi.fn(), handle: vi.fn() };

  return { default: { app, ipcMain } };
});

vi.mock('os', () => ({ default: { platform: () => updaterHarness.platform } }));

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
      updaterHarness.options.push(_options);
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
  readUpdateChannelState: () => updaterHarness.channelState,
  recordPendingUpdate: updaterHarness.recordPendingUpdate,
  recordUpdateFailure: vi.fn(() => ({ lastUpdateResult: undefined })),
  shouldAutoInstallVersion: vi.fn(() => true),
}));

vi.mock('./macSelfInstall', () => ({
  launchMacInstaller: updaterHarness.launchMacInstaller,
  stageMacUpdate: updaterHarness.stageMacUpdate,
}));

vi.mock('@pkg/config/settingsImpl', () => ({
  getSettings: () => ({ application: { updater: { enabled: updaterHarness.updaterEnabled, autoInstall: updaterHarness.autoInstallEnabled } } }),
}));

vi.mock('./MainProcessUpdateInstallSafety', () => ({
  MainProcessUpdateInstallSafety: class {
    getBusyReason(): undefined { return undefined }
  },
}));

vi.mock('@pkg/main/mainEvents', async() => {
  const { EventEmitter: NodeEventEmitter } = await import('node:events');
  const emitter = new NodeEventEmitter();

  updaterHarness.settingsEvents = emitter;

  return { default: emitter };
});

vi.mock('@pkg/main/restartCoordinator', () => ({
  isRestartRequested: () => false,
  requestUpdateRestart: updaterHarness.requestUpdateRestart,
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
    updaterHarness.options.length = 0;
    updaterHarness.currentVersion = '1.0.0';
    updaterHarness.platform = 'linux';
    updaterHarness.channelState = { channel: 'lts', pinnedVersion: undefined };
    updaterHarness.updaterEnabled = true;
    updaterHarness.autoInstallEnabled = true;
    updaterHarness.recordPendingUpdate.mockReset();
    updaterHarness.requestUpdateRestart.mockReset();
    updaterHarness.launchMacInstaller.mockReset().mockResolvedValue(undefined);
    updaterHarness.stageMacUpdate.mockReset().mockResolvedValue({ appPath: '/Applications/Sulla Desktop.app', stagedAppPath: '/tmp/Sulla Desktop.app', stageDir: '/tmp/stage' });
    updaterHarness.checkForUpdates.mockReset().mockResolvedValue({ updateInfo: { version: '2.0.0' } });
    updaterHarness.resolveCheck = undefined;
    timerHarness.entries.length = 0;

    const updaterModule = await import('./index');

    setupUpdate = updaterModule.default;
    reconfigureUpdater = updaterModule.reconfigureUpdater;
  });

  afterEach(() => {
    reconfigureUpdater?.();
    updaterHarness.settingsEvents?.removeAllListeners();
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

  // risk: staged nightly discovery — a -dev build must read the pinned nightly feed, not dev-mac.yml or the public channel.
  it('uses the pinned version folder and nightly feed even from a dev prerelease', async() => {
    updaterHarness.currentVersion = '1.8.2-dev.c1b2e46b9';
    updaterHarness.channelState = { channel: 'lts', pinnedVersion: '1.8.3-nightly.20261222.1' };

    await expect(setupUpdate!(false)).resolves.toBe(false);

    const options = updaterHarness.options[0] as { url: string; channel?: string };
    const updater = updaterHarness.instances[0] as unknown as { allowDowngrade: boolean };

    expect(options.url).toContain('/releases/v1.8.3-nightly.20261222.1/');
    expect(options.channel).toBe('nightly');
    expect(updater.allowDowngrade).toBe(true);
  });

  // risk: unattended update install — only the separate autoInstall preference may request a restart after verification.
  it('installs and requests restart after a verified download when autoInstall is enabled', async() => {
    await expect(setupUpdate!(true)).resolves.toBe(false);
    updaterHarness.instances[0]!.emit('update-downloaded', { version: '2.0.0' });

    await vi.waitFor(() => expect(updaterHarness.recordPendingUpdate).toHaveBeenCalledWith('2.0.0'));
    expect(updaterHarness.requestUpdateRestart).toHaveBeenCalledWith(expect.any(Function), true);
  });

  // risk: user preference — autoInstall defaults off independently of automatic checks and downloads.
  it('does not auto-install a downloaded update when autoInstall is disabled', async() => {
    updaterHarness.autoInstallEnabled = false;
    await expect(setupUpdate!(true)).resolves.toBe(false);
    updaterHarness.instances[0]!.emit('update-downloaded', { version: '2.0.0' });

    expect(updaterHarness.recordPendingUpdate).not.toHaveBeenCalled();
    expect(updaterHarness.requestUpdateRestart).not.toHaveBeenCalled();
  });

  // risk: setting separation — disabling periodic checks must not override an explicit autoInstall choice for a manually checked update.
  it('keeps autoInstall independent from the automatic-check setting', async() => {
    updaterHarness.updaterEnabled = false;
    await expect(setupUpdate!(false)).resolves.toBe(false);
    updaterHarness.instances[0]!.emit('update-downloaded', { version: '2.0.0' });

    await vi.waitFor(() => expect(updaterHarness.recordPendingUpdate).toHaveBeenCalledWith('2.0.0'));
    expect(updaterHarness.requestUpdateRestart).toHaveBeenCalledWith(expect.any(Function), true);
  });

  // risk: macOS updater handoff — autoInstall must wait for the staged app and use the rollback-safe installer before relaunch.
  it('stages and hands off a Mac update without an install click when autoInstall is enabled', async() => {
    updaterHarness.platform = 'darwin';
    await expect(setupUpdate!(true)).resolves.toBe(false);
    updaterHarness.instances[0]!.emit('update-downloaded', { version: '2.0.0', downloadedFile: '/tmp/update.zip' });

    await vi.waitFor(() => expect(updaterHarness.recordPendingUpdate).toHaveBeenCalledWith('2.0.0'));

    expect(updaterHarness.stageMacUpdate).toHaveBeenCalledWith('/tmp/update.zip', '2.0.0');
    expect(updaterHarness.launchMacInstaller).toHaveBeenCalledWith({ appPath: '/Applications/Sulla Desktop.app', stagedAppPath: '/tmp/Sulla Desktop.app', stageDir: '/tmp/stage' });
    expect(updaterHarness.requestUpdateRestart).toHaveBeenCalledWith(expect.any(Function), false);
  });

  // risk: update configuration — a failed configuration must not start repeated checks when settings are toggled.
  it('does not retry a configuration failure through the settings-update listener', async() => {
    vi.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(new Error('temporary updater configuration failure'));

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

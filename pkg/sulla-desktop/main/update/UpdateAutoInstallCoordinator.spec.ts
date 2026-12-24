// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { UpdateAutoInstallCoordinator } from './UpdateAutoInstallCoordinator';

describe('UpdateAutoInstallCoordinator', () => {
  // risk: user preference — the default-off autoInstall setting must not install or schedule a restart.
  it('does not install a verified update when autoInstall is disabled', async() => {
    const install = vi.fn().mockResolvedValue(undefined);
    const getBusyReason = vi.fn().mockResolvedValue(undefined);
    const setRetryTimer = vi.fn((_callback: () => void, _delayMs: number) => () => undefined);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const coordinator = new UpdateAutoInstallCoordinator({
      isEnabled: () => false,
      getBusyReason,
      install,
      logger,
      setRetryTimer,
    });

    await coordinator.onVerifiedUpdateDownloaded('1.8.3-nightly.20261222.1');

    expect(getBusyReason).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(setRetryTimer).not.toHaveBeenCalled();

    await coordinator.onSettingsChanged();
    expect(install).not.toHaveBeenCalled();
  });

  // risk: unattended install — when opted in and idle, a checksum-verified update is installed without an install click.
  it('installs a verified update when autoInstall is enabled and the app is idle', async() => {
    const install = vi.fn().mockResolvedValue(undefined);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const coordinator = new UpdateAutoInstallCoordinator({
      isEnabled: () => true,
      getBusyReason: () => undefined,
      install,
      logger,
    });

    await coordinator.onVerifiedUpdateDownloaded('1.8.3-nightly.20261222.1');

    expect(install).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith('[update] auto-install starting 1.8.3-nightly.20261222.1');
  });

  // risk: active work — a busy graph/job must defer the install and retry exactly once once work becomes idle.
  it('defers while busy and installs once after the app becomes idle', async() => {
    let busyReason: string | undefined = 'an agent graph/run or chat stream is active';
    let retry: (() => void) | undefined;
    let retryDelayMs = 0;
    const install = vi.fn().mockResolvedValue(undefined);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const coordinator = new UpdateAutoInstallCoordinator({
      isEnabled: () => true,
      getBusyReason: () => busyReason,
      install,
      logger,
      setRetryTimer: (callback, delayMs) => {
        retry = callback;
        retryDelayMs = delayMs;
        return () => { retry = undefined; };
      },
    });

    await coordinator.onVerifiedUpdateDownloaded('1.8.3-nightly.20261222.1');

    expect(install).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith('[update] auto-install deferred: an agent graph/run or chat stream is active');
    expect(retryDelayMs).toBe(3 * 60 * 1000);
    expect(retry).toBeDefined();

    busyReason = undefined;
    retry!();
    await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(1));
    expect(logger.info).toHaveBeenCalledWith('[update] auto-install starting 1.8.3-nightly.20261222.1');
    expect(install).toHaveBeenCalledTimes(1);
  });
});

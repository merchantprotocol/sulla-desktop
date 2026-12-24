// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Portions Copyright SUSE LLC and the Rancher Desktop contributors, licensed under
// the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// Modifications Copyright (c) 2025-2026 Merchant Protocol LLC, licensed under the
// GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * This module contains code for handling auto-updates.
 */

import fs from 'fs';
import os from 'os';

import { GenericServerOptions } from 'builder-util-runtime';
import Electron from 'electron';
import {
  AppImageUpdater, MacUpdater, AppUpdater, ProgressInfo, UpdateInfo,
} from 'electron-updater';
import { ElectronAppAdapter } from 'electron-updater/out/ElectronAppAdapter';
import semver from 'semver';
import yaml from 'yaml';

import { UpdateCheckSchedule } from './UpdateCheckSchedule';
import { MainProcessUpdateInstallSafety } from './MainProcessUpdateInstallSafety';
import { UpdateAutoInstallCoordinator } from './UpdateAutoInstallCoordinator';
import { updateEvents, updateManager } from './UpdateManager';
import { readUpdateChannelState, recordPendingUpdate, recordUpdateFailure, recordUpdateSuccess, shouldAutoInstallVersion } from './channelState';
import { MacUpdateHealthGate } from './MacUpdateHealthGate';
import { launchMacInstaller, stageMacUpdate, type StagedMacUpdate } from './macSelfInstall';

import { Settings } from '@pkg/config/settings';
import { getSettings } from '@pkg/config/settingsImpl';
import mainEvent from '@pkg/main/mainEvents';
import { isRestartRequested, requestUpdateRestart } from '@pkg/main/restartCoordinator';
import Logging from '@pkg/utils/logging';
import * as window from '@pkg/window';

const console = Logging.update;

new MacUpdateHealthGate({
  platform: () => os.platform(),
  events: mainEvent,
  recordHealthyUpdate: () => recordUpdateSuccess(),
  onHealthyUpdate: result => updateEvents.emit('install-succeeded', result),
  logger: console,
}).start();

/** State describes how for into start up we are. */
enum State {
  /** Startup hasn't been attempted yet. */
  UNCONFIGURED,
  /** No update configuration; updates are not available. */
  NO_CONFIGURATION,
  /** Updater has been configured, but no checks have been triggered. */
  CONFIGURED,
  /** We have triggered at least one update check. */
  CHECKED,
  /** An update is being downloaded; suppress checks. */
  DOWNLOADING,
  /** An update is pending; we should not check again. */
  UPDATE_PENDING,
  /** An error has occurred configuring the updater. */
  ERROR,
}
let state: State = State.UNCONFIGURED;

/** How often to re-check; the generic feed doesn't say. */
const DEFAULT_UPDATE_INTERVAL = 6 * 60 * 60 * 1000;

let autoUpdater: AppUpdater | undefined;
/** When we should check for updates next, and whether automatic checks are on. */
const checkSchedule = new UpdateCheckSchedule();
checkSchedule.setIntervalMs(DEFAULT_UPDATE_INTERVAL);
const updateInstallSafety = new MainProcessUpdateInstallSafety();
const autoInstallCoordinator = new UpdateAutoInstallCoordinator({
  isEnabled: () => getSettings().application.updater.autoInstall,
  getBusyReason: () => updateInstallSafety.getBusyReason(),
  install: () => installQueuedUpdate(),
  logger: console,
});

let macStagingPromise: Promise<StagedMacUpdate> | undefined;

export interface UpdateState {
  configured: boolean;
  available:  boolean;
  downloaded: boolean;
  error?:     Error;
  info?:      AnyUpdateInfo;
  progress?:  ProgressInfo;
}
const updateState: UpdateState = {
  configured: false, available: false, downloaded: false,
};

Electron.ipcMain.on('update-state', () => {
  window.send('update-state', updateState);
});

Electron.ipcMain.on('update-apply', () => {
  installQueuedUpdate().catch(error => console.error('[update] install request failed', error));
});

/**
 * Quit the app and install a queued update.
 * No-op if the updater isn't configured or updates are force-disabled.
 */
export async function installQueuedUpdate(): Promise<void> {
  const updater = autoUpdater;

  if (!updater || process.env.SULLA_FORCE_UPDATES_ENABLED) {
    console.warn('[update] installQueuedUpdate: updater not configured or disabled');

    return;
  }
  if (!updateState.info?.version || os.platform() === 'darwin' && !macStagingPromise || os.platform() !== 'darwin' && !updateState.downloaded) {
    console.warn('[update] installQueuedUpdate: no checksum-verified download is pending');
    return;
  }
  if (isRestartRequested()) {
    console.warn('[update] installQueuedUpdate: another restart is already in progress');
    return;
  }

  try {
    if (os.platform() === 'darwin') {
      const staged = await macStagingPromise;
      if (!staged) throw new Error('The macOS update is not staged.');

      // Spawn before coordinated shutdown: if this fails, the app remains alive.
      await launchMacInstaller(staged);
    }
  } catch (error) {
    // Staging failures are already recorded by stageVerifiedMacUpdate. A helper
    // spawn failure happens later, so persist it here while leaving the app up.
    if (os.platform() === 'darwin' && updateState.downloaded) {
      const message = error instanceof Error ? error.message : String(error);
      const channelState = recordUpdateFailure(updateState.info.version, message);

      console.error(`[update] mac installer spawn failed: ${ message }`);
      state = State.ERROR;
      updateState.error = new Error(message);
      updateState.downloaded = false;
      window.send('update-state', updateState);
      updateEvents.emit('raw-state', updateState);
      updateEvents.emit('install-failed', channelState.lastUpdateResult);
    }
    return;
  }
  if (!updateState.downloaded) {
    console.warn('[update] installQueuedUpdate: staging has not completed');
    return;
  }

  // electron-updater emits update-downloaded only after its DownloadedUpdateHelper
  // has validated the artifact against latest-mac.yml's sha512.
  recordPendingUpdate(updateState.info.version);
  requestUpdateRestart(() => {
    if (os.platform() === 'darwin') {
      console.info('[update] mac installer handoff');
      Electron.app.exit(0);
    } else {
      updater.quitAndInstall(false, true);
    }
  }, os.platform() !== 'darwin');
}

function stageVerifiedMacUpdate(zipPath: string, targetVersion: string): Promise<StagedMacUpdate> {
  if (macStagingPromise) return macStagingPromise;

  macStagingPromise = new Promise<StagedMacUpdate>((resolve, reject) => {
    const startedAt = Date.now();
    console.info('[update] mac staging started');
    stageMacUpdate(zipPath, targetVersion).then((staged) => {
      console.info(`[update] mac staged in ${ Math.round((Date.now() - startedAt) / 1000) }s`);
      resolve(staged);
    }).catch((error: Error) => {
      if (error) {
        const message = (error.message || String(error)).split('\n', 1)[0]
          .replace(/https?:\/\/\S+/g, '').trim().slice(0, 240)
          || 'Sulla could not stage the update.';
        console.error(`[update] mac staging failed: ${ message }`);
        const channelState = recordUpdateFailure(targetVersion, message);
        updateState.error = new Error(message);
        updateState.downloaded = false;
        window.send('update-state', updateState);
        updateEvents.emit('raw-state', updateState);
        updateEvents.emit('install-failed', channelState.lastUpdateResult);
        reject(error);
      }
    });
  });

  return macStagingPromise;
}

/** Queue a checksum-verified download for safe-moment automatic installation when opted in. */
function scheduleAutomaticInstall(version: string): void {
  if (!shouldAutoInstallVersion(version)) {
    console.warn(`[update] automatic install suppressed for rolled-back version ${ version }`);
    return;
  }
  void autoInstallCoordinator.onVerifiedUpdateDownloaded(version);
}

/**
 * Update info from the feed. The generic provider sends plain UpdateInfo; the
 * optional fields stay so the renderer's update views keep their shape.
 */
type AnyUpdateInfo = UpdateInfo & { nextUpdateTime?: number; unsupportedUpdateAvailable?: boolean };

/**
 * Return a new AppUpdater; if no update configuration is available, returns
 * undefined. The configuration is app-update.yml, which electron-builder writes
 * from the publish block in packaging/electron-builder.yml (dev builds read
 * dev-app-update.yml instead): electron-updater's generic provider reading
 * latest-mac.yml from the releases bucket.
 */
async function getUpdater(): Promise<AppUpdater | undefined> {
  let updater: AppUpdater;

  try {
    const { appUpdateConfigPath } = new ElectronAppAdapter();
    let fileContents : string;

    try {
      fileContents = await fs.promises.readFile(appUpdateConfigPath, { encoding: 'utf8' });
    } catch (ex) {
      if ((ex as NodeJS.ErrnoException).code === 'ENOENT') {
        console.debug(`No update configuration found in ${ appUpdateConfigPath }`);

        return undefined;
      }
      throw ex;
    }
    const parsed: GenericServerOptions = yaml.parse(fileContents);
    const channelState = readUpdateChannelState();
    const configured = new URL(parsed.url.endsWith('/') ? parsed.url : `${ parsed.url }/`);
    const feedUrl = channelState.pinnedVersion
      ? new URL(`../../releases/v${ channelState.pinnedVersion }/`, configured).toString()
      : channelState.channel === 'nightly'
        ? new URL('../nightly/', configured).toString()
        : configured.toString();
    const pinnedChannel = channelState.pinnedVersion
      ? semver.prerelease(channelState.pinnedVersion)?.[0] === 'nightly' ? 'nightly' : 'latest'
      : undefined;
    const options: GenericServerOptions = {
      ...parsed,
      url: feedUrl,
      // electron-updater normally derives its feed filename from the installed
      // version (-dev, -rc, etc.). A pinned nightly uses the staged version's
      // nightly-mac.yml regardless of the current prerelease.
      ...(pinnedChannel ? { channel: pinnedChannel } : {}),
    };

    switch (os.platform()) {
    case 'darwin':
      updater = new MacUpdater(options);
      break;
    case 'linux':
      updater = new AppImageUpdater(options);
      break;
    default:
      throw new Error(`Don't know how to create updater for platform ${ os.platform() }`);
    }
  } catch (e) {
    console.error(e);
    throw e;
  }

  if (process.env.SULLA_FORCE_UPDATES_ENABLED) {
    updater.forceDevUpdateConfig = true;
  }

  updater.logger = console;
  updater.autoDownload = true;
  const channelState = readUpdateChannelState();
  updater.allowDowngrade = !!channelState.pinnedVersion || (channelState.channel === 'lts' && /-/.test(Electron.app.getVersion()));
  updater.autoInstallOnAppQuit = false;
  updater.on('error', (error) => {
    console.debug('update: error:', error);
    // The configured updater can retry once its failed download leaves DOWNLOADING.
    if (state === State.DOWNLOADING) state = State.CHECKED;
    updateState.error = error;
    updateState.downloaded = false;
    window.send('update-state', updateState);
    updateEvents.emit('raw-state', updateState);
  });
  updater.on('checking-for-update', () => {
    console.debug('update: checking for update');
    updateState.available = false;
    updateState.downloaded = false;
    updateEvents.emit('checking');
  });
  updater.on('update-available', (info) => {
    console.debug('update: update available:', info);
    updateState.available = true;
    updateState.info = info;
    updateState.downloaded = state === State.UPDATE_PENDING;
    window.send('update-state', updateState);
    updateEvents.emit('raw-state', updateState);
  });
  updater.on('update-not-available', (info) => {
    console.debug('update: not available:', info);
    updateState.available = false;
    updateState.info = info;
    updateState.downloaded = false;
    window.send('update-state', updateState);
    updateEvents.emit('raw-state', updateState);
  });
  updater.on('download-progress', (progress) => {
    if (state === State.CHECKED || state === State.UPDATE_PENDING) {
      state = State.DOWNLOADING;
    }
    updateState.progress = progress;
    updateState.downloaded = false;
    window.send('update-state', updateState);
    updateEvents.emit('raw-state', updateState);
  });
  updater.on('update-downloaded', (info) => {
    console.debug('update: downloaded:', info);
    updateState.info = info;
    updateState.error = undefined;
    // Prevent the updater from downloading the update again; it will clobber
    // the existing download.
    updater.autoDownload = false;

    if (os.platform() !== 'darwin') {
      if (state === State.DOWNLOADING) state = State.UPDATE_PENDING;
      updateState.downloaded = true;
      window.send('update-state', updateState);
      updateEvents.emit('raw-state', updateState);
      scheduleAutomaticInstall(info.version);
      return;
    }

    const downloadedFile = (info as typeof info & { downloadedFile?: string }).downloadedFile;

    if (!downloadedFile) {
      const error = new Error('The verified macOS update path was not provided.');
      const channelState = recordUpdateFailure(info.version, error.message);
      updateState.error = error;
      updateState.downloaded = false;
      window.send('update-state', updateState);
      updateEvents.emit('raw-state', updateState);
      updateEvents.emit('install-failed', channelState.lastUpdateResult);
      return;
    }
    updateState.downloaded = false;
    window.send('update-state', updateState);
    updateEvents.emit('raw-state', updateState);
    stageVerifiedMacUpdate(downloadedFile, info.version).then(() => {
      state = State.UPDATE_PENDING;
      updateState.downloaded = true;
      updateState.error = undefined;
      window.send('update-state', updateState);
      updateEvents.emit('raw-state', updateState);
      scheduleAutomaticInstall(info.version);
    }).catch(() => {
      state = State.ERROR;
      macStagingPromise = undefined;
    });
  });

  return updater;
}

mainEvent.on('settings-update', (settings: Settings) => {
  void autoInstallCoordinator.onSettingsChanged();
  const enabled = settings.application.updater.enabled;

  checkSchedule.autoChecks = enabled;
  updateManager.setUpdaterEnabled(enabled);
  if (!enabled) {
    // Turning automatic checks off stops the scheduled re-check right away.
    // Manual "Check now" still works through the UpdateManager.
    checkSchedule.cancel();

    return;
  }
  const canResumeFromError = state === State.ERROR && updateState.configured && autoUpdater !== undefined;

  if ((state === State.CONFIGURED || state === State.CHECKED || canResumeFromError) && !checkSchedule.isScheduled) {
    // Resume after the setting was off or a prior check failed.
    state = State.CHECKED;
    doInitialUpdateCheck().catch((err) => {
      console.error('Automatic update check failed:', err);
    });
  }
});


/** Drop the cached updater so a changed channel/feed takes effect immediately. */
export function reconfigureUpdater(): void {
  checkSchedule.cancel();
  autoInstallCoordinator.cancelPendingUpdate();
  autoUpdater?.removeAllListeners();
  autoUpdater = undefined;
  macStagingPromise = undefined;
  state = State.UNCONFIGURED;
  updateState.configured = false;
  updateState.available = false;
  updateState.downloaded = false;
  updateState.error = undefined;
  updateState.info = undefined;
  updateState.progress = undefined;
}

/**
 * Set up the updater and, when enabled, start checking for updates.
 * application.updater.enabled controls checking and downloading. A verified
 * update installs and restarts automatically only when application.updater.autoInstall
 * is true and the main-process work guard reports a safe idle moment.
 *
 * @param enabled Whether updates are enabled
 * @returns Whether the update is being installed (always false).
 */
export default async function setupUpdate(enabled: boolean): Promise<boolean> {
  console.debug(`Setting up updater... enabled=${ enabled }`);
  checkSchedule.autoChecks = enabled;
  if (state === State.UNCONFIGURED) {
    try {
      const newUpdater = await getUpdater();

      if (!newUpdater?.isUpdaterActive()) {
        console.debug(`No update configuration found.`);
        state = State.NO_CONFIGURATION;

        return false;
      }
      autoUpdater = newUpdater;
    } catch (ex) {
      state = State.ERROR;
      throw ex;
    }
  }
  if (!autoUpdater) {
    return false;
  }
  updateState.configured = true;
  window.send('update-state', updateState);
  state = State.CONFIGURED;

  if (!enabled) {
    return false;
  }

  try {
    // Mark the check as active before handing it off; updater events can arrive before its promise settles.
    state = State.CHECKED;

    return await doInitialUpdateCheck();
  } catch (ex) {
    // If setting up the check fails, don't prevent application startup.
    state = State.ERROR;
    console.error(`Error setting up updater:`, ex);

    return false;
  }
}

/**
 * Do the initial update check.
 * @precondition autoUpdater has been set up.
 * @returns Whether the update is being installed (always false).
 */
async function doInitialUpdateCheck(): Promise<boolean> {
  const updater = autoUpdater;

  if (!updater || !updateState.configured) return false;

  triggerUpdateCheck(updater).catch((error) => {
    // A startup or background check failure should be visible but must not block app startup.
    if (updater === autoUpdater && state !== State.DOWNLOADING && state !== State.UPDATE_PENDING) state = State.ERROR;
    console.error('Automatic update check failed:', error);
  });

  return false;
}

/**
 * Trigger an update check, and set up the timer to re-check again later.
 */
async function triggerUpdateCheck(updater = autoUpdater) {
  if (!updater || updater !== autoUpdater || !updateState.configured || !checkSchedule.autoChecks) {
    return;
  }
  // A retry after a failed startup check is eligible to transition into a download.
  if (state === State.ERROR) state = State.CHECKED;
  let shouldScheduleNext = true;
  try {
    if (state !== State.DOWNLOADING) {
      const result = await updater.checkForUpdates();

      if (updater !== autoUpdater) return;

      if (!result) {
        // The updater has no active check surface (usually an unpackaged build); preserve no-timer behavior.
        shouldScheduleNext = false;
        return;
      }

      const updateInfo: AnyUpdateInfo = result.updateInfo;
      const givenTimeDelta = updateInfo.nextUpdateTime
        ? updateInfo.nextUpdateTime - Date.now()
        : DEFAULT_UPDATE_INTERVAL;

      // Enforce at least one minute between checks, even if the server is reporting
      // bad times.
      checkSchedule.setIntervalMs(Math.max(givenTimeDelta, 60_000));
    }
  } finally {
    // A transient feed or download error must not permanently disable checking.
    // Keep the selected interval if we have one; startup failures use the default.
    if (updater === autoUpdater && updateState.configured && shouldScheduleNext && checkSchedule.autoChecks && state !== State.UNCONFIGURED) {
      checkSchedule.scheduleNext(() => triggerUpdateCheck(updater).catch((error) => {
        console.error('Automatic update check failed:', error);
      }));
    }
  }
}

export { supportUpdateApi } from './UpdateManager';
export type { UpdateChannel, UpdateChannelSetter } from './channelState';

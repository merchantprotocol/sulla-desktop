// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { app } from 'electron';
import semver from 'semver';

export type UpdateChannel = 'lts' | 'nightly';
export type UpdateChannelSetter = 'user' | string;
export interface UpdateChannelState {
  version: 1;
  channel: UpdateChannel;
  pinnedVersion?: string;
  setBy: UpdateChannelSetter;
  setAt: string;
  /** The last macOS version restored by the installer; automatic installs stay blocked until a newer version arrives. */
  blockedAutoInstallVersion?: string;
  pendingInstall?: { previousVersion: string; targetVersion: string; channel: UpdateChannel; verifiedAt: string };
  lastUpdateResult?: {
    previousVersion: string;
    newVersion: string;
    channel: UpdateChannel;
    completedAt: string;
    status?: 'completed' | 'failed';
    error?: string;
    rolledBack?: boolean;
  };
}

export const UPDATE_CHANNEL_STATE_FILE = 'update-channel.json';

function initialState(): UpdateChannelState {
  return { version: 1, channel: 'lts', setBy: 'user', setAt: new Date(0).toISOString() };
}

function filePath(): string { return path.join(app.getPath('userData'), UPDATE_CHANNEL_STATE_FILE) }

function versionMarkerPath(version: string, extension: 'ok' | 'failed'): string {
  const safeVersion = version.replace(/[^A-Za-z0-9.+-]/g, '_');

  return path.join(app.getPath('userData'), 'update-health', `${ safeVersion }.${ extension }`);
}

export function readUpdateChannelState(): UpdateChannelState {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath(), 'utf8')) as Partial<UpdateChannelState>;
    const channel = parsed.channel === 'nightly' ? 'nightly' : 'lts';
    return { ...initialState(), ...parsed, version: 1, channel };
  } catch { return initialState() }
}

export function writeUpdateChannelState(state: UpdateChannelState): void {
  const target = filePath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${ target }.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, target);
}

export function setUpdateChannel(channel: UpdateChannel, options: { pinnedVersion?: string; setBy: UpdateChannelSetter }): UpdateChannelState {
  const pinnedVersion = options.pinnedVersion?.trim();
  if (pinnedVersion && !semver.valid(pinnedVersion)) throw new Error('pinnedVersion must be valid semver.');
  if (!options.setBy || (options.setBy !== 'user' && options.setBy.length > 160)) throw new Error('setBy must be user or a support session id.');
  const state = readUpdateChannelState();
  const next: UpdateChannelState = {
    ...state, channel, setBy: options.setBy, setAt: new Date().toISOString(),
    ...(pinnedVersion ? { pinnedVersion } : { pinnedVersion: undefined }),
  };
  writeUpdateChannelState(next);
  return next;
}

export function recordPendingUpdate(targetVersion: string): void {
  const state = readUpdateChannelState();
  state.pendingInstall = {
    previousVersion: app.getVersion(), targetVersion, channel: state.channel, verifiedAt: new Date().toISOString(),
  };
  writeUpdateChannelState(state);
}

export function reconcileCompletedUpdate(platform: NodeJS.Platform = process.platform): UpdateChannelState {
  const state = readUpdateChannelState();
  // macOS installs are completed only after the replacement app reports that
  // its core services are ready. Other platforms retain their existing
  // version-change completion behaviour.
  if (platform !== 'darwin' && state.pendingInstall && state.pendingInstall.previousVersion !== app.getVersion()) {
    state.lastUpdateResult = {
      previousVersion: state.pendingInstall.previousVersion,
      newVersion: app.getVersion(),
      channel: state.pendingInstall.channel,
      completedAt: new Date().toISOString(), status: 'completed',
    };
    delete state.pendingInstall;
    writeUpdateChannelState(state);
  }
  return state;
}

/** Record success after the new macOS process has reached managed-services readiness. */
export function recordUpdateSuccess(targetVersion: string = app.getVersion(), platform: NodeJS.Platform = process.platform): UpdateChannelState | undefined {
  const state = readUpdateChannelState();
  const pending = state.pendingInstall;

  if (platform !== 'darwin' || app.getVersion() !== targetVersion || pending?.targetVersion !== targetVersion) {
    return undefined;
  }

  const markerPath = versionMarkerPath(targetVersion, 'ok');
  const temporaryMarkerPath = `${ markerPath }.${ process.pid }.tmp`;
  const completedPendingState: UpdateChannelState = {
    ...state,
    lastUpdateResult: {
      previousVersion: pending.previousVersion,
      newVersion: targetVersion,
      channel: pending.channel,
      completedAt: new Date().toISOString(),
      status: 'completed',
    },
  };

  if (completedPendingState.blockedAutoInstallVersion && (targetVersion === completedPendingState.blockedAutoInstallVersion || semver.gt(targetVersion, completedPendingState.blockedAutoInstallVersion))) {
    delete completedPendingState.blockedAutoInstallVersion;
  }
  const next: UpdateChannelState = { ...completedPendingState };

  // Stage the marker first, persist the result, then publish the marker. The
  // helper can only discard rollback after both durable steps have succeeded.
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(temporaryMarkerPath, `${ new Date().toISOString() }\n`, { mode: 0o600 });
  let markerPublished = false;
  try {
    // Keep pendingInstall until the marker is published. If the new process
    // dies between these writes, the rollback record can still replace this
    // provisional success with an accurate failure result.
    writeUpdateChannelState(completedPendingState);
    fs.renameSync(temporaryMarkerPath, markerPath);
    markerPublished = true;
    delete next.pendingInstall;
    writeUpdateChannelState(next);
  } catch (error) {
    fs.rmSync(temporaryMarkerPath, { force: true });
    // If publishing failed before the final marker, restore the prior state so
    // the helper's timeout can still record a rollback. After publication the
    // durable result remains successful even if pruning pendingInstall fails.
    if (!markerPublished) writeUpdateChannelState(state);
    throw error;
  }

  return next;
}

/** Consume the helper's rollback record on the restored app's next startup. */
export function reconcileInstallerFailure(platform: NodeJS.Platform = process.platform): UpdateChannelState {
  const state = readUpdateChannelState();
  const pending = state.pendingInstall;

  if (platform !== 'darwin' || !pending || pending.previousVersion !== app.getVersion()) return state;

  const failurePath = versionMarkerPath(pending.targetVersion, 'failed');
  let message: string;

  try {
    message = fs.readFileSync(failurePath, 'utf8').trim();
  } catch {
    return state;
  }
  if (!message) message = `Update to ${ pending.targetVersion } failed and was rolled back.`;

  const next = recordUpdateFailure(pending.targetVersion, message, { rolledBack: true });

  fs.rmSync(failurePath, { force: true });
  return next;
}

/** Return whether a verified download is allowed to auto-install. A failed version stays blocked until a newer one arrives. */
export function shouldAutoInstallVersion(version: string): boolean {
  const state = readUpdateChannelState();
  const blockedVersion = state.blockedAutoInstallVersion;

  if (!blockedVersion) return true;
  if (!semver.valid(version) || !semver.valid(blockedVersion) || !semver.gt(version, blockedVersion)) return false;

  delete state.blockedAutoInstallVersion;
  writeUpdateChannelState(state);
  return true;
}

/** Persist an installer failure so local and remote Support can explain why no restart occurred. */
export function recordUpdateFailure(targetVersion: string, error: string, options: { rolledBack?: boolean } = {}): UpdateChannelState {
  const state = readUpdateChannelState();
  state.lastUpdateResult = {
    previousVersion: app.getVersion(),
    newVersion: targetVersion,
    channel: state.channel,
    completedAt: new Date().toISOString(),
    status: 'failed',
    error: error.slice(0, 240),
    rolledBack: options.rolledBack ?? false,
  };
  if (options.rolledBack) state.blockedAutoInstallVersion = targetVersion;
  delete state.pendingInstall;
  writeUpdateChannelState(state);
  return state;
}

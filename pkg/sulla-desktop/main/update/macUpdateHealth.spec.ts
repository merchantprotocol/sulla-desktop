// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const updateHarness = vi.hoisted(() => ({ userData: '', currentVersion: '1.0.0' }));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => name === 'userData' ? updateHarness.userData : '',
    getVersion: () => updateHarness.currentVersion,
  },
}));

import { MacUpdateHealthGate } from './MacUpdateHealthGate';
import { recordPendingUpdate, recordUpdateSuccess, reconcileInstallerFailure, readUpdateChannelState, shouldAutoInstallVersion, writeUpdateChannelState } from './channelState';

describe('macOS update health handshake', () => {
  let userData: string;

  beforeEach(() => {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-mac-update-health-'));
    updateHarness.userData = userData;
    updateHarness.currentVersion = '1.0.0';
    writeUpdateChannelState({ version: 1, channel: 'lts', setBy: 'user', setAt: new Date(0).toISOString() });
  });

  afterEach(() => fs.rmSync(userData, { recursive: true, force: true }));

  // risk: update availability — a process-only or window-only startup must never cause the installer to discard its rollback bundle.
  it('writes the health marker and success record only after core services are ready', () => {
    recordPendingUpdate('2.0.0');
    updateHarness.currentVersion = '2.0.0';
    const events = new EventEmitter();
    const publish = vi.fn();
    const gate = new MacUpdateHealthGate({
      platform: () => 'darwin',
      events,
      recordHealthyUpdate: () => recordUpdateSuccess(updateHarness.currentVersion, 'darwin'),
      onHealthyUpdate: publish,
      logger: { info: vi.fn(), error: vi.fn() },
    });
    const marker = path.join(userData, 'update-health', '2.0.0.ok');

    gate.start();
    expect(fs.existsSync(marker)).toBe(false);
    expect(readUpdateChannelState().pendingInstall?.targetVersion).toBe('2.0.0');

    events.emit('sulla-managed-services-ready');

    expect(fs.existsSync(marker)).toBe(true);
    expect(readUpdateChannelState()).toMatchObject({
      pendingInstall: undefined,
      lastUpdateResult: { previousVersion: '1.0.0', newVersion: '2.0.0', status: 'completed' },
    });
    expect(publish).toHaveBeenCalledOnce();
  });

  // risk: rollback reporting — a restored old app must consume the helper's failure record and expose a durable failed result.
  it('records a helper rollback failure and blocks that version from automatic reinstall', () => {
    recordPendingUpdate('2.0.0');
    const healthDir = path.join(userData, 'update-health');

    fs.mkdirSync(healthDir, { recursive: true });
    fs.writeFileSync(path.join(healthDir, '2.0.0.failed'), 'The new application did not report core-services health within 10s.\n');

    expect(reconcileInstallerFailure('darwin')).toMatchObject({
      blockedAutoInstallVersion: '2.0.0',
      pendingInstall: undefined,
      lastUpdateResult: {
        previousVersion: '1.0.0', newVersion: '2.0.0', status: 'failed', rolledBack: true,
      },
    });
    expect(fs.existsSync(path.join(healthDir, '2.0.0.failed'))).toBe(false);
    expect(shouldAutoInstallVersion('2.0.0')).toBe(false);
    expect(shouldAutoInstallVersion('2.0.1')).toBe(true);
    expect(readUpdateChannelState().blockedAutoInstallVersion).toBeUndefined();
  });
});

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/config/settingsImpl', () => ({ getSettings: () => undefined }));
vi.mock('@pkg/main/mainEvents', () => ({ default: { on: () => undefined } }));

import {
  TrainingLogsPreference,
  type TrainingLogsSettingsSource,
  type TrainingLogsSettingsValue,
  type TrainingLogsState,
} from '@pkg/agent/services/TrainingLogsPreference';
import { TrainingLogsFolderStatus, type TrainingLogsFolderProbe } from '@pkg/agent/services/TrainingLogsFolderStatus';

const DEFAULT_DIR = '/home/tester/sulla/logs';
const HOME_DIR = '/home/tester';

/** settings.json stand-in: holds one saved value and replays every save to subscribers. */
class FakeSettingsSource implements TrainingLogsSettingsSource {
  private readonly listeners: ((value: TrainingLogsSettingsValue | undefined) => void)[] = [];

  constructor(private value: TrainingLogsSettingsValue | undefined) {}

  current() {
    return this.value;
  }

  subscribe(listener: (value: TrainingLogsSettingsValue | undefined) => void) {
    this.listeners.push(listener);
  }

  save(value: TrainingLogsSettingsValue | undefined) {
    this.value = value;
    this.listeners.forEach(listener => listener(value));
  }
}

function preferenceFor(source: FakeSettingsSource) {
  return new TrainingLogsPreference(source, () => DEFAULT_DIR, () => HOME_DIR);
}

describe('TrainingLogsPreference', () => {
  // Human story: a user who never touched the setting gets no training logs, so ~/sulla/logs stops filling their disk.
  // Requested: 2026-12-15 17:32 PT
  // Source: TRAINING-LOGS-BRIEF.md (Jonathon quote) · ACCEPTANCE-training-logs.md L1, L9
  // Regression caught: a fresh or upgraded install with no saved choice (or a malformed one) writing conv_*.jsonl.
  it('reads as off for a fresh install, an upgrade with no saved choice and malformed saved values', async () => {
    const { defaultSettings } = await import('@pkg/config/settings');

    expect(defaultSettings.application.trainingLogs.enabled).toBe(false);

    for (const saved of [undefined, {}, { enabled: 'true' }, { enabled: 1 }, { enabled: null }] as TrainingLogsSettingsValue[]) {
      const preference = preferenceFor(new FakeSettingsSource(saved as TrainingLogsSettingsValue | undefined));

      expect(preference.isEnabled()).toBe(false);
      expect(preference.directory()).toBe(DEFAULT_DIR);
    }
    expect(preferenceFor(new FakeSettingsSource({ enabled: true })).isEnabled()).toBe(true);
  });

  // Human story: a user flips Training logs on or off and it takes effect for new activity right away, without restarting Sulla.
  // Requested: 2026-12-15 17:32 PT (switch) and 17:36 PT (folder choice live)
  // Source: ACCEPTANCE-training-logs.md L6, L13
  // Regression caught: a cached flag/folder that only refreshes after restart, or a listener that misses a flip or folder change.
  it('applies every saved flip and folder change immediately and tells listeners once per real change', () => {
    const source = new FakeSettingsSource(undefined);
    const preference = preferenceFor(source);
    const heard: TrainingLogsState[] = [];

    preference.onChange(state => heard.push(state));
    expect(preference.isEnabled()).toBe(false);

    source.save({ enabled: true, directory: '' });
    expect(preference.snapshot()).toEqual({ enabled: true, directory: DEFAULT_DIR });

    source.save({ enabled: true, directory: '/Volumes/Archive/training' });
    expect(preference.directory()).toBe('/Volumes/Archive/training');

    // An unrelated settings save re-sends the same value: nobody is told about a change that did not happen.
    source.save({ enabled: true, directory: '/Volumes/Archive/training' });

    source.save({ enabled: false, directory: '/Volumes/Archive/training' });
    expect(preference.isEnabled()).toBe(false);

    expect(heard).toEqual([
      { enabled: true, directory: DEFAULT_DIR },
      { enabled: true, directory: '/Volumes/Archive/training' },
      { enabled: false, directory: '/Volumes/Archive/training' },
    ]);
  });

  // Human story: a user chooses where training logs go; the saved folder (including ~ paths) is the one Sulla writes to.
  // Requested: 2026-12-15 17:36 PT
  // Source: TRAINING-LOGS-BRIEF.md Change 2026-12-15 17:37 PT · ACCEPTANCE-training-logs.md L13
  // Regression caught: a chosen folder silently replaced by another path (e.g. "~/x" written under the app cwd).
  it('resolves the saved folder to the absolute folder the user chose, defaulting only when none is chosen', () => {
    const preference = preferenceFor(new FakeSettingsSource(undefined));

    expect(preference.resolveDirectory('')).toBe(DEFAULT_DIR);
    expect(preference.resolveDirectory('   ')).toBe(DEFAULT_DIR);
    expect(preference.resolveDirectory(undefined)).toBe(DEFAULT_DIR);
    expect(preference.resolveDirectory('~/training')).toBe(path.join(HOME_DIR, 'training'));
    expect(preference.resolveDirectory('/Volumes/Drive/logs')).toBe('/Volumes/Drive/logs');
    expect(preference.isDefaultDirectory('/Volumes/Drive/logs')).toBe(false);
    expect(preference.isDefaultDirectory(DEFAULT_DIR)).toBe(true);
  });
});

/** Fake filesystem answers for permission states root in CI can't reproduce. */
class FakeProbe implements TrainingLogsFolderProbe {
  constructor(
    private readonly dirs: Record<string, boolean>,
    private readonly writable: Set<string>,
  ) {}

  async isDirectory(target: string) {
    return this.dirs[target];
  }

  async isWritable(target: string) {
    return this.writable.has(target);
  }
}

describe('TrainingLogsFolderStatus', () => {
  const created: string[] = [];

  afterEach(() => {
    for (const dir of created.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Human story: a user whose chosen training-log folder is gone (unplugged drive) gets a plain warning, and Sulla never creates or writes a folder elsewhere.
  // Requested: 2026-12-15 17:36 PT
  // Source: TRAINING-LOGS-BRIEF.md Change 2026-12-15 17:37 PT · ACCEPTANCE-training-logs.md L13
  // Regression caught: checking a missing chosen folder reports ok or creates it on disk.
  it('reports a missing chosen folder as missing and never creates it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'training-logs-status-'));
    created.push(root);
    const chosen = path.join(root, 'unplugged-drive', 'logs');

    const report = await new TrainingLogsFolderStatus().check(chosen, false);

    expect(report.status).toBe('missing');
    expect(fs.existsSync(path.join(root, 'unplugged-drive'))).toBe(false);

    expect((await new TrainingLogsFolderStatus().check(root, false)).status).toBe('ok');
  });

  // Human story: a read-only chosen folder (or a file where the folder should be) shows a warning instead of pretending logs are saved.
  // Requested: 2026-12-15 17:36 PT
  // Source: ACCEPTANCE-training-logs.md L13
  // Regression caught: a read-only folder or a file at the path reported as ok; a missing default folder under an unwritable parent reported ok.
  it('reports read-only folders, files in the way and unwritable default parents as not_writable', async () => {
    const probe = new FakeProbe(
      { '/ro': true, '/file': false, '/home/tester': true, '/locked': true },
      new Set(['/home/tester']),
    );
    const status = new TrainingLogsFolderStatus(probe);

    expect((await status.check('/ro', false)).status).toBe('not_writable');
    expect((await status.check('/file', false)).status).toBe('not_writable');
    // The default folder is created on first write, so a missing default is fine when its parent is writable.
    expect((await status.check('/home/tester/sulla/logs', true)).status).toBe('ok');
    expect((await status.check('/locked/sulla/logs', true)).status).toBe('not_writable');
  });
});

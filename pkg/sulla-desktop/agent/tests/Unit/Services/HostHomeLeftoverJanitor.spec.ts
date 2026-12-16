// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HostHomeLeftoverJanitorTask } from '@pkg/main/vmStorageRetention/HostHomeLeftoverJanitorTask';
import type { HomeLeftoverJobLiveness, HomeLeftoverJobLivenessPort } from '@pkg/main/vmStorageRetention/repositories/HomeLeftoverJobLivenessRepository';
import { VmStorageMaintenanceSettings } from '@pkg/main/vmStorageRetention/VmStorageMaintenanceSettings';
import type { VmRetentionTaskContext, VmStorageRetentionLogger } from '@pkg/main/vmStorageRetention/VmStorageRetentionTypes';

const NOW = Date.now();
const HOUR_MS = 60 * 60 * 1000;
const FINISHED_JOB = 'agent-job-1797000000000-1';
const RUNNING_JOB = 'agent-job-1797000000000-2';

/** Only the job registry is stubbed; every file operation is real, in a temp home. */
class StubJobRegistry implements HomeLeftoverJobLivenessPort {
  constructor(private readonly states: Record<string, HomeLeftoverJobLiveness>) {}

  async liveness(jobIds: string[]): Promise<Map<string, HomeLeftoverJobLiveness>> {
    return new Map(jobIds.filter(id => this.states[id]).map(id => [id, this.states[id]]));
  }
}

class MemoryLogger implements VmStorageRetentionLogger {
  readonly lines: string[] = [];
  info(message: string): void { this.lines.push(message) }
  warn(message: string): void { this.lines.push(message) }
  error(message: string): void { this.lines.push(message) }
}

class TempHome {
  readonly root = fs.mkdtempSync(path.join(os.tmpdir(), 'home-leftovers-'));

  /** Creates `relative` with one 1000-byte file, every entry last changed `ageMs` ago. */
  leftover(relative: string, ageMs = 2 * HOUR_MS): string {
    const dir = path.join(this.root, relative);
    fs.mkdirSync(path.join(dir, 'build'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'build', 'bundle.js'), Buffer.alloc(1000));
    const when = new Date(NOW - ageMs);
    for (const entry of [path.join(dir, 'build', 'bundle.js'), path.join(dir, 'build'), dir]) fs.utimesSync(entry, when, when);
    return dir;
  }

  exists(relative: string): boolean {
    return fs.existsSync(path.join(this.root, relative));
  }

  remove(): void {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

function context(overrides: Partial<VmRetentionTaskContext> & { stored?: Record<string, unknown> } = {}): VmRetentionTaskContext {
  const { stored, ...rest } = overrides;
  return {
    dryRun:         false,
    manual:         false,
    freedSoFarBytes: 0,
    settings:       VmStorageMaintenanceSettings.fromStored(stored ?? {}),
    ...rest,
  };
}

describe('HostHomeLeftoverJanitorTask', () => {
  let home: TempHome;
  let logger: MemoryLogger;

  beforeEach(() => {
    home = new TempHome();
    logger = new MemoryLogger();
  });

  afterEach(() => home.remove());

  function task(states: Record<string, HomeLeftoverJobLiveness> = { [FINISHED_JOB]: 'finished', [RUNNING_JOB]: 'live' }): HostHomeLeftoverJanitorTask {
    return new HostHomeLeftoverJanitorTask({ homeDir: home.root, fs: fs.promises, jobs: new StubJobRegistry(states), logger, now: () => NOW });
  }

  // risk: irreversible delete — only idle, finished-job leftovers go, with bytes on the receipt.
  it('removes idle mdm-preview build folders and finished-job download folders and reports bytes freed', async() => {
    home.leftover('Sites/sulla/.mdm-preview.abc123');
    home.leftover(`${ FINISHED_JOB }-download`);

    const receipt = await task().run(context());

    expect(home.exists('Sites/sulla/.mdm-preview.abc123')).toBe(false);
    expect(home.exists(`${ FINISHED_JOB }-download`)).toBe(false);
    expect(home.exists('Sites/sulla')).toBe(true);
    expect(receipt.status).toBe('completed');
    expect(receipt.bytesFreed).toBe(2000);
    expect(logger.lines.filter(line => line.startsWith('Removed home leftover'))).toHaveLength(2);
    expect(logger.lines.join('\n')).toContain('(1000 bytes)');
  });

  // risk: deleting in-progress work — a file changed inside the idle window keeps the folder.
  it('keeps a folder with anything changed inside the idle window', async() => {
    const dir = home.leftover('Sites/sulla/.mdm-preview.fresh');
    const recent = new Date(NOW - 5 * 60 * 1000);
    fs.utimesSync(path.join(dir, 'build', 'bundle.js'), recent, recent);

    const receipt = await task().run(context());

    expect(home.exists('Sites/sulla/.mdm-preview.fresh/build/bundle.js')).toBe(true);
    expect(receipt.bytesFreed).toBe(0);
  });

  // risk: deleting a running agent's download.
  it('keeps the download folder of a running job and of a job the registry does not know', async() => {
    home.leftover(`${ RUNNING_JOB }-download`);
    home.leftover('agent-job-1797000000000-99-download');

    await task().run(context());

    expect(home.exists(`${ RUNNING_JOB }-download`)).toBe(true);
    expect(home.exists('agent-job-1797000000000-99-download')).toBe(true);
  });

  // risk: escaping home through a symlink.
  it('never follows a symlinked leftover or a symlinked parent', async() => {
    const outside = new TempHome();
    try {
      const target = outside.leftover('victim');
      fs.symlinkSync(target, path.join(home.root, `${ FINISHED_JOB }-download`));
      outside.leftover('Sites/sulla/.mdm-preview.elsewhere');
      fs.symlinkSync(path.join(outside.root, 'Sites'), path.join(home.root, 'Sites'));

      await task().run(context());

      expect(outside.exists('victim/build/bundle.js')).toBe(true);
      expect(outside.exists('Sites/sulla/.mdm-preview.elsewhere/build/bundle.js')).toBe(true);
      expect(fs.lstatSync(path.join(home.root, `${ FINISHED_JOB }-download`)).isSymbolicLink()).toBe(true);
    } finally {
      outside.remove();
    }
  });

  // risk: deleting the user's own folders.
  it('keeps directories that do not match the exact patterns', async() => {
    for (const relative of ['Sites/sulla/mdm-preview.x', 'Sites/other/.mdm-preview.x', '.mdm-preview.x', `${ FINISHED_JOB }-downloads`, `my-${ FINISHED_JOB }-download`, 'agent-job-abc-download', 'Downloads']) {
      home.leftover(relative);
    }

    await task().run(context());

    for (const relative of ['Sites/sulla/mdm-preview.x', 'Sites/other/.mdm-preview.x', '.mdm-preview.x', `${ FINISHED_JOB }-downloads`, `my-${ FINISHED_JOB }-download`, 'agent-job-abc-download', 'Downloads']) {
      expect(home.exists(relative)).toBe(true);
    }
  });

  // risk: deleting with maintenance turned off.
  it('deletes nothing when the master maintenance switch is off', async() => {
    home.leftover('Sites/sulla/.mdm-preview.abc123');
    const ctx = context({ stored: { maintenanceEnabled: false } });

    expect(task().schedule(ctx.settings).enabled).toBe(false);
    const receipt = await task().run(ctx);

    expect(receipt.status).toBe('skipped');
    expect(home.exists('Sites/sulla/.mdm-preview.abc123')).toBe(true);
  });

  // risk: a dry run that mutates.
  it('deletes nothing in a dry run but reports what it would free', async() => {
    home.leftover('Sites/sulla/.mdm-preview.abc123');
    home.leftover(`${ FINISHED_JOB }-download`);

    const receipt = await task().run(context({ dryRun: true }));

    expect(home.exists('Sites/sulla/.mdm-preview.abc123')).toBe(true);
    expect(home.exists(`${ FINISHED_JOB }-download`)).toBe(true);
    expect(receipt.status).toBe('dry-run');
    expect(receipt.bytesFreed).toBe(2000);
  });
});

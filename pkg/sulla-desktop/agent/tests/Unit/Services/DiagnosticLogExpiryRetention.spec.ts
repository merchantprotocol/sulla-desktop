// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { DiagnosticLogExpiryRetentionTask } from '@pkg/main/vmStorageRetention/DiagnosticLogExpiryRetentionTask';
import { VmStorageMaintenanceSettings } from '@pkg/main/vmStorageRetention/VmStorageMaintenanceSettings';
import { VmStorageRetentionRunner } from '@pkg/main/vmStorageRetention/VmStorageRetentionRunner';
import { VmStorageRetentionStateStore } from '@pkg/main/vmStorageRetention/VmStorageRetentionStateStore';
import { VmStorageMaintenanceDisabledError } from '@pkg/main/vmStorageRetention/VmStorageRetentionTypes';
import { DiagnosticLogExpiryTask } from '@pkg/utils/DiagnosticLogExpiryTask';
import { APPLICATION_DIAGNOSTIC_LOG_NAMES, DiagnosticLogPathLock } from '@pkg/utils/DiagnosticLogFileWriter';
import type { DiagnosticLogPathSafety } from '@pkg/utils/DiagnosticLogPathSafety';

import { SearchConversationLogsWorker } from '../../../tools/meta/search_conversation_logs';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-15T12:00:00Z');

/** Only the OS process/lsof scan is stubbed; every file operation is real. */
class StubPathSafety implements DiagnosticLogPathSafety {
  readonly openPaths = new Set<string>();
  hasOpenDescriptor(filePath: string): boolean { return this.openPaths.has(path.resolve(filePath)) }
  refreshOpenDescriptorSnapshots(): boolean { return true }
  isMountedPath(): boolean { return false }
}

class DiagnosticLogFixture {
  readonly base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-s5-expiry-')));
  readonly conversationRoot = path.join(this.base, 'sulla-logs');
  readonly applicationRoot = path.join(this.base, 'app-logs');
  readonly outsideRoot = path.join(this.base, 'outside');
  readonly safety = new StubPathSafety();
  readonly logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  constructor() {
    for (const dir of [this.conversationRoot, this.applicationRoot, this.outsideRoot]) fs.mkdirSync(dir, { recursive: true });
  }

  expiry(): DiagnosticLogExpiryTask {
    return new DiagnosticLogExpiryTask(
      { application: this.applicationRoot, conversation: this.conversationRoot },
      { logger: this.logger, pathSafety: this.safety, now: () => NOW },
    );
  }

  write(root: string, name: string, ageDays: number, bytes = 64): string {
    const filePath = path.join(root, name);
    fs.writeFileSync(filePath, 'x'.repeat(bytes));
    const mtime = new Date(NOW - ageDays * DAY_MS);
    fs.utimesSync(filePath, mtime, mtime);
    return filePath;
  }

  expiredPaths(): string[] {
    return this.logger.info.mock.calls
      .map(([line]) => String(line))
      .filter(line => line.startsWith('[diagnostic-log-expiry]'))
      .map(line => /path=(\S+)/.exec(line)?.[1] ?? '');
  }

  dispose(): void { fs.rmSync(this.base, { recursive: true, force: true }) }
}

class RunnerFixture {
  readonly state = new VmStorageRetentionStateStore('/unused/vm-storage-retention-state.json');

  constructor(private readonly logs: DiagnosticLogFixture, lastRunAt?: number) {
    vi.spyOn(this.state, 'read').mockResolvedValue({
      version: 1,
      taskLastRunAt: lastRunAt === undefined ? {} : { 'diagnostic-log-expiry': lastRunAt },
      lastRun: null,
    } as any);
    vi.spyOn(this.state, 'write').mockResolvedValue();
  }

  run(settings: VmStorageMaintenanceSettings, request: Partial<Parameters<VmStorageRetentionRunner['runPass']>[1]> = {}) {
    const runner = new VmStorageRetentionRunner(
      [new DiagnosticLogExpiryRetentionTask(this.logs.expiry())],
      this.state,
      this.logs.logger,
      () => NOW,
    );
    return runner.runPass(settings, { trigger: 'scheduled', dryRun: false, ...request });
  }
}

const fixtures: DiagnosticLogFixture[] = [];
function fixture(): DiagnosticLogFixture {
  const created = new DiagnosticLogFixture();
  fixtures.push(created);
  return created;
}

afterEach(() => {
  while (fixtures.length) fixtures.pop()!.dispose();
  vi.restoreAllMocks();
});

const APP_LOG = APPLICATION_DIAGNOSTIC_LOG_NAMES[0];

describe('S5 diagnostic log expiry on the maintenance timer', () => {
  it('expires conversation logs after 7 days and app logs after 14, logging each expiry', async() => {
    // risk: data accuracy — the wrong age budget deletes logs a user still needs, or keeps them forever.
    const logs = fixture();
    const oldConversation = logs.write(logs.conversationRoot, 'conv_sulla-desktop_thread_old.log', 8);
    const freshConversation = logs.write(logs.conversationRoot, 'conv_sulla-desktop_thread_new.log', 6);
    const transcript = logs.write(logs.conversationRoot, 'conv_thread_old.jsonl', 30);
    const oldApplication = logs.write(logs.applicationRoot, APP_LOG, 15);
    const midApplication = logs.write(logs.applicationRoot, APPLICATION_DIAGNOSTIC_LOG_NAMES[1], 10);

    const result = await new RunnerFixture(logs).run(VmStorageMaintenanceSettings.defaults());

    expect(result.tasks).toMatchObject([{ name: 'diagnostic-log-expiry', status: 'completed' }]);
    expect(fs.existsSync(oldConversation)).toBe(false);
    expect(fs.existsSync(oldApplication)).toBe(false);
    expect(fs.existsSync(freshConversation)).toBe(true);
    expect(fs.existsSync(midApplication)).toBe(true);
    // risk: irreversible — the canonical JSONL transcript is never a diagnostic log.
    expect(fs.existsSync(transcript)).toBe(true);
    expect(logs.expiredPaths().sort()).toEqual(['conv_sulla-desktop_thread_old.log', APP_LOG].sort());
    expect(result.tasks[0]?.bytesFreed).toBe(128);
  });

  it('ages pre-S5 <channel>_<id>.log conversation logs with the same budget', async() => {
    // risk: storage — legacy logs outside the budget would grow forever.
    const logs = fixture();
    const legacyOld = logs.write(logs.conversationRoot, 'sulla-desktop_thread_1700000000000_1.log', 9);
    const legacyNew = logs.write(logs.conversationRoot, 'mobile-relay_thread_1700000000000_2.log', 1);

    await new RunnerFixture(logs).run(VmStorageMaintenanceSettings.defaults());

    expect(fs.existsSync(legacyOld)).toBe(false);
    expect(fs.existsSync(legacyNew)).toBe(true);
  });

  it('removes the oldest conversation logs first when the size budget is exceeded', async() => {
    // risk: storage — the size cap must trim oldest-first and stop once under budget.
    const logs = fixture();
    const settings = VmStorageMaintenanceSettings.fromStored({ conversationLogsMaxMb: 16 });
    const mib = 1024 * 1024;
    const oldest = logs.write(logs.conversationRoot, 'conv_a.log', 3, 8 * mib);
    const middle = logs.write(logs.conversationRoot, 'conv_b.log', 2, 8 * mib);
    const newest = logs.write(logs.conversationRoot, 'conv_c.log', 1, 8 * mib);

    await new RunnerFixture(logs).run(settings);

    expect(fs.existsSync(oldest)).toBe(false);
    expect(fs.existsSync(middle)).toBe(true);
    expect(fs.existsSync(newest)).toBe(true);
  });

  it('deletes nothing when storage.maintenance.enabled is false', async() => {
    // risk: consent — the master switch must stop every destructive maintenance task.
    const logs = fixture();
    const old = logs.write(logs.conversationRoot, 'conv_old.log', 30);
    const settings = VmStorageMaintenanceSettings.fromStored({ maintenanceEnabled: false });

    const result = await new RunnerFixture(logs).run(settings, { trigger: 'manual' });

    expect(result.tasks).toMatchObject([{ status: 'skipped', notes: ['disabled'] }]);
    expect(fs.existsSync(old)).toBe(true);
  });

  it('deletes nothing when storage.diagnosticLogs.enabled is false', async() => {
    // risk: consent — the per-task switch is honoured on its own.
    const logs = fixture();
    const old = logs.write(logs.applicationRoot, APP_LOG, 30);
    const settings = VmStorageMaintenanceSettings.fromStored({ diagnosticLogsEnabled: false });

    const result = await new RunnerFixture(logs).run(settings, { trigger: 'manual' });

    expect(result.tasks).toMatchObject([{ status: 'skipped', notes: ['disabled'] }]);
    expect(fs.existsSync(old)).toBe(true);
  });

  it('stops before unlinking when maintenance is turned off during the pass', async() => {
    // risk: consent — disabling mid-pass must be re-checked before each mutation.
    const logs = fixture();
    const old = logs.write(logs.conversationRoot, 'conv_old.log', 30);
    let checks = 0;
    const mutationGuard = {
      assertAllowed: async() => {
        checks += 1;
        // The runner's own pre-task check passes; the task's per-unlink check sees the switch off.
        if (checks > 1) throw new VmStorageMaintenanceDisabledError();
      },
    };

    const result = await new RunnerFixture(logs).run(VmStorageMaintenanceSettings.defaults(), { mutationGuard });

    expect(fs.existsSync(old)).toBe(true);
    expect(result.tasks[0]?.status).not.toBe('completed');
  });

  it('honours storage.diagnosticLogs.intervalHours between scheduled passes', async() => {
    // risk: performance — the task must ride the existing timer at its own interval, not every tick.
    const logs = fixture();
    const old = logs.write(logs.conversationRoot, 'conv_old.log', 30);
    const settings = VmStorageMaintenanceSettings.fromStored({ diagnosticLogsIntervalHours: 6 });

    const notDue = await new RunnerFixture(logs, NOW - 2 * 60 * 60 * 1000).run(settings);
    expect(notDue.tasks).toMatchObject([{ status: 'skipped', notes: ['not-due'] }]);
    expect(fs.existsSync(old)).toBe(true);

    const due = await new RunnerFixture(logs, NOW - 7 * 60 * 60 * 1000).run(settings);
    expect(due.tasks).toMatchObject([{ status: 'completed' }]);
    expect(fs.existsSync(old)).toBe(false);
  });

  it('reports but does not delete in a dry run', async() => {
    // risk: irreversible — a dry run must never mutate the filesystem.
    const logs = fixture();
    const old = logs.write(logs.conversationRoot, 'conv_old.log', 30, 100);

    const result = await new RunnerFixture(logs).run(VmStorageMaintenanceSettings.defaults(), { trigger: 'manual', dryRun: true });

    expect(result.tasks).toMatchObject([{ status: 'dry-run', bytesFreed: 100 }]);
    expect(fs.existsSync(old)).toBe(true);
    expect(logs.expiredPaths()).toEqual([]);
  });

  it('keeps a file a live writer holds open while expiring closed ones', async() => {
    // risk: data loss — unlinking an open log loses the writer's later lines.
    const logs = fixture();
    const open = logs.write(logs.conversationRoot, 'conv_open.log', 30);
    const closed = logs.write(logs.conversationRoot, 'conv_closed.log', 30);
    logs.safety.openPaths.add(open);

    await new RunnerFixture(logs).run(VmStorageMaintenanceSettings.defaults());

    expect(fs.existsSync(open)).toBe(true);
    expect(fs.existsSync(closed)).toBe(false);
  });

  it('never follows a symlink out of the log root', async() => {
    // risk: data loss — a diagnostic-looking link must not delete a file outside the root.
    const logs = fixture();
    const outside = logs.write(logs.outsideRoot, 'secret.txt', 30);
    fs.symlinkSync(outside, path.join(logs.conversationRoot, 'conv_link.log'));

    await new RunnerFixture(logs).run(VmStorageMaintenanceSettings.defaults());

    expect(fs.existsSync(outside)).toBe(true);
    expect(fs.readFileSync(outside, 'utf8')).toHaveLength(64);
  });
});

describe('S5 diagnostic log settings', () => {
  it('defaults to 7 days / 256 MiB and 14 days / 512 MiB, hourly', () => {
    // risk: data accuracy — the acceptance budgets are the defaults.
    const settings = VmStorageMaintenanceSettings.defaults();
    expect(settings.diagnosticLogsEnabled).toBe(true);
    expect(settings.diagnosticLogsIntervalMs).toBe(60 * 60 * 1000);
    expect(settings.diagnosticLogBudgets()).toEqual({
      conversation: { maxAgeMs: 7 * DAY_MS, maxBytes: 256 * 1024 * 1024 },
      application: { maxAgeMs: 14 * DAY_MS, maxBytes: 512 * 1024 * 1024 },
    });
  });

  it('falls back to defaults for invalid stored values and rejects them on write', () => {
    // risk: storage — a bad stored value must not disable or zero the budget.
    const settings = VmStorageMaintenanceSettings.fromStored({
      conversationLogsMaxMb: 'lots',
      conversationLogsMaxAgeDays: 0,
      applicationLogsMaxMb: 12.5,
      diagnosticLogsIntervalHours: 500,
    } as any);
    expect(settings.diagnosticLogBudgets()).toEqual(VmStorageMaintenanceSettings.defaults().diagnosticLogBudgets());
    expect(settings.diagnosticLogsIntervalMs).toBe(60 * 60 * 1000);
    expect(() => VmStorageMaintenanceSettings.validatePatch({ 'storage.diagnosticLogs.conversationMaxMb': 8 })).toThrow();
    expect(VmStorageMaintenanceSettings.validatePatch({ 'storage.diagnosticLogs.applicationMaxAgeDays': 30 }))
      .toEqual({ applicationLogsMaxAgeDays: 30 });
  });

  it('reports diagnostic logs disabled whenever the master switch is off', () => {
    // risk: consent — storage.maintenance.enabled=false overrides the per-task switch.
    expect(VmStorageMaintenanceSettings.fromStored({ maintenanceEnabled: false }).diagnosticLogsEnabled).toBe(false);
  });
});

class LockFixture {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-s5-lock-')));
  readonly filePath = path.join(this.root, 'conv_locked.log');
  readonly lockRoot = path.join(this.root, '.sulla-diagnostic-locks');
  readonly key = createHash('sha256').update(this.filePath).digest('hex');
  readonly lockDirectory = path.join(this.lockRoot, this.key);
  readonly guardDirectory = path.join(this.lockRoot, `${ this.key }.reclaim`);

  constructor() { fs.mkdirSync(this.lockRoot, { recursive: true }) }

  lock(now: number): DiagnosticLogPathLock {
    return new DiagnosticLogPathLock(this.filePath, fs, () => now);
  }

  emptyDirectory(directory: string, ageMs: number): void {
    fs.mkdirSync(directory);
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(directory, at, at);
  }

  ownedLock(pid: number, acquiredAt: number): void {
    fs.mkdirSync(this.lockDirectory);
    fs.writeFileSync(path.join(this.lockDirectory, 'owner.json'), JSON.stringify({ pid, acquiredAt, token: randomUUID() }));
  }

  dispose(): void { fs.rmSync(this.root, { recursive: true, force: true }) }
}

describe('S5 diagnostic log lock reclaim', () => {
  const locks: LockFixture[] = [];
  const lockFixture = (): LockFixture => { const created = new LockFixture(); locks.push(created); return created };
  afterEach(() => { while (locks.length) locks.pop()!.dispose() });

  it('reclaims an empty ownerless lock left by a crash, but not a fresh one', () => {
    // risk: availability — a crash between mkdir and the owner write must not block a log forever.
    const fresh = lockFixture();
    fresh.emptyDirectory(fresh.lockDirectory, 1_000);
    expect(fresh.lock(Date.now()).acquire()).toBe(false);

    const stale = lockFixture();
    stale.emptyDirectory(stale.lockDirectory, 60_000);
    const lock = stale.lock(Date.now());
    expect(lock.acquire()).toBe(true);
    lock.release();
  });

  it('reclaims a reclaim guard left by a crashed reclaimer', () => {
    // risk: availability — a stale guard must not make every later reclaim fail closed.
    const locks = lockFixture();
    locks.emptyDirectory(locks.guardDirectory, 60_000);
    locks.emptyDirectory(locks.lockDirectory, 60_000);
    expect(locks.lock(Date.now()).acquire()).toBe(true);
    expect(fs.existsSync(locks.guardDirectory)).toBe(false);
  });

  it('treats a 10-minute-old lock as abandoned even if its PID is alive (PID reuse)', () => {
    // risk: availability — a reused PID must not pin a dead lock.
    const now = Date.now();
    const recent = lockFixture();
    recent.ownedLock(process.pid, now - 60_000);
    expect(recent.lock(now).acquire()).toBe(false);

    const abandoned = lockFixture();
    abandoned.ownedLock(process.pid, now - 11 * 60_000);
    expect(abandoned.lock(now).acquire()).toBe(true);
  });

  it('ages a lock stamped in the future after a clock step', () => {
    // risk: availability — a clock moved backwards must not make a lock look fresh forever.
    const now = Date.now();
    const skewed = lockFixture();
    skewed.ownedLock(process.pid, now + 11 * 60_000);
    expect(skewed.lock(now).acquire()).toBe(true);
  });
});

describe('S5 legacy conversation logs stay searchable', () => {
  class Worker extends SearchConversationLogsWorker {
    run(input: Record<string, unknown>) { return this._validatedCall(input) }
  }

  it('finds pre-S5 <channel>_<id>.log files by thread and in the recency listing', async() => {
    // risk: data accuracy — upgrading must not hide a user's older conversation logs.
    const logs = fixture();
    fs.writeFileSync(path.join(logs.conversationRoot, 'sulla-desktop_thread_42.log'), 'legacy line needle\n');
    fs.writeFileSync(path.join(logs.conversationRoot, 'sulla-desktop_thread_420.log'), 'other thread needle\n');
    const worker = new Worker({ resolveLogsDir: () => logs.conversationRoot, getFileAssociations: async() => ({ log_file: null }) });

    const byThread = await worker.run({ thread_id: 'thread_42', keyword: 'needle' });
    expect(byThread.responseString).toContain('sulla-desktop_thread_42.log');
    expect(byThread.responseString).not.toContain('sulla-desktop_thread_420.log');

    const recent = await worker.run({ days: 1 });
    expect(recent.responseString).toContain('sulla-desktop_thread_42.log');
  });
});

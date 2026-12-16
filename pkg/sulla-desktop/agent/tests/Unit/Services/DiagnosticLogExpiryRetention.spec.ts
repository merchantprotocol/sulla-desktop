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
import {
  APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES,
  APPLICATION_DIAGNOSTIC_LOG_NAMES,
  ApplicationDiagnosticLogFileWriter,
  DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY,
  DiagnosticLogPathLock,
} from '@pkg/utils/DiagnosticLogFileWriter';
import {
  LsofCommand,
  ProcessDiagnosticLogPathSafety,
  type DiagnosticLogPathSafety,
  type LsofResult,
} from '@pkg/utils/DiagnosticLogPathSafety';
import { Log } from '@pkg/utils/logging';
import { spawnFile } from '@pkg/utils/childProcess';


const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-15T12:00:00Z');

/** Only the OS process/lsof scan is stubbed; every file operation is real. */
class StubPathSafety implements DiagnosticLogPathSafety {
  readonly openPaths = new Set<string>();
  hasOpenDescriptor(filePath: string): boolean { return this.openPaths.has(path.resolve(filePath)) }
  async refreshOpenDescriptorSnapshots(): Promise<boolean> { return true }
  isMountedPath(): boolean { return false }
}

class DiagnosticLogFixture {
  readonly base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-s5-expiry-')));
  readonly applicationRoot = path.join(this.base, 'app-logs');
  readonly outsideRoot = path.join(this.base, 'outside');
  readonly safety = new StubPathSafety();
  readonly logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  constructor() {
    for (const dir of [this.applicationRoot, this.outsideRoot]) fs.mkdirSync(dir, { recursive: true });
  }

  expiry(): DiagnosticLogExpiryTask {
    return new DiagnosticLogExpiryTask(
      { application: this.applicationRoot },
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
const [, APP_LOG_B, APP_LOG_C, APP_LOG_D] = APPLICATION_DIAGNOSTIC_LOG_NAMES;

describe('S5 app log expiry on the maintenance timer', () => {
  it('expires app logs after 14 days and logs each expiry', async() => {
    // risk: data accuracy — the wrong age budget deletes logs a user still needs, or keeps them forever.
    const logs = fixture();
    const old = logs.write(logs.applicationRoot, APP_LOG, 15);
    const recent = logs.write(logs.applicationRoot, APP_LOG_B, 10);

    const result = await new RunnerFixture(logs).run(VmStorageMaintenanceSettings.defaults());

    expect(result.tasks).toMatchObject([{ name: 'diagnostic-log-expiry', status: 'completed', bytesFreed: 64 }]);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);
    expect(logs.expiredPaths()).toEqual([APP_LOG]);
  });

  it('never expires, caps or deletes conversation transcripts or per-conversation logs', async() => {
    // risk: irreversible — training logs have no retention; the user chooses where they live.
    const logs = fixture();
    const settings = VmStorageMaintenanceSettings.fromStored({ applicationLogsMaxMb: 16 });
    const keep = [
      logs.write(logs.applicationRoot, 'conv_thread_1700000000000_1.jsonl', 90, 4 * 1024 * 1024),
      logs.write(logs.applicationRoot, 'conv_thread_1700000000000_1.log', 90, 4 * 1024 * 1024),
      logs.write(logs.applicationRoot, 'sulla-desktop_thread_1700000000000_2.log', 90, 16 * 1024 * 1024),
    ];
    const old = logs.write(logs.applicationRoot, APP_LOG, 30);

    await new RunnerFixture(logs).run(settings);

    for (const file of keep) expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(old)).toBe(false);
  });

  it('removes the oldest app logs first when the size budget is exceeded', async() => {
    // risk: storage — the size cap must trim oldest-first and stop once under budget.
    const logs = fixture();
    const settings = VmStorageMaintenanceSettings.fromStored({ applicationLogsMaxMb: 16 });
    const mib = 1024 * 1024;
    const oldest = logs.write(logs.applicationRoot, APP_LOG_B, 3, 8 * mib);
    const middle = logs.write(logs.applicationRoot, APP_LOG_C, 2, 8 * mib);
    const newest = logs.write(logs.applicationRoot, APP_LOG_D, 1, 8 * mib);

    await new RunnerFixture(logs).run(settings);

    expect(fs.existsSync(oldest)).toBe(false);
    expect(fs.existsSync(middle)).toBe(true);
    expect(fs.existsSync(newest)).toBe(true);
  });

  it('deletes nothing when storage.maintenance.enabled is false', async() => {
    // risk: consent — the master switch must stop every destructive maintenance task.
    const logs = fixture();
    const old = logs.write(logs.applicationRoot, APP_LOG, 30);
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
    const old = logs.write(logs.applicationRoot, APP_LOG, 30);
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
    const old = logs.write(logs.applicationRoot, APP_LOG, 30);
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
    const old = logs.write(logs.applicationRoot, APP_LOG, 30, 100);

    const result = await new RunnerFixture(logs).run(VmStorageMaintenanceSettings.defaults(), { trigger: 'manual', dryRun: true });

    expect(result.tasks).toMatchObject([{ status: 'dry-run', bytesFreed: 100 }]);
    expect(fs.existsSync(old)).toBe(true);
    expect(logs.expiredPaths()).toEqual([]);
  });

  it('keeps a file a live writer holds open while expiring closed ones', async() => {
    // risk: data loss — unlinking an open log loses the writer's later lines.
    const logs = fixture();
    const open = logs.write(logs.applicationRoot, APP_LOG, 30);
    const closed = logs.write(logs.applicationRoot, APP_LOG_B, 30);
    logs.safety.openPaths.add(open);

    await new RunnerFixture(logs).run(VmStorageMaintenanceSettings.defaults());

    expect(fs.existsSync(open)).toBe(true);
    expect(fs.existsSync(closed)).toBe(false);
  });

  it('never follows a symlink out of the log root', async() => {
    // risk: data loss — an allowlisted name that is a link must not delete a file outside the root.
    const logs = fixture();
    const outside = logs.write(logs.outsideRoot, 'secret.txt', 30);
    fs.symlinkSync(outside, path.join(logs.applicationRoot, APP_LOG));

    await new RunnerFixture(logs).run(VmStorageMaintenanceSettings.defaults());

    expect(fs.existsSync(outside)).toBe(true);
    expect(fs.readFileSync(outside, 'utf8')).toHaveLength(64);
  });
});

describe('S5 app log settings', () => {
  it('defaults to 14 days / 512 MiB, hourly, with no conversation budget', () => {
    // risk: data accuracy — the acceptance budget is the default and conversation logs have none.
    const settings = VmStorageMaintenanceSettings.defaults();
    expect(settings.diagnosticLogsEnabled).toBe(true);
    expect(settings.diagnosticLogsIntervalMs).toBe(60 * 60 * 1000);
    expect(settings.diagnosticLogBudgets()).toEqual({
      application: { maxAgeMs: 14 * DAY_MS, maxBytes: 512 * 1024 * 1024 },
    });
    expect(() => VmStorageMaintenanceSettings.validatePatch({ 'storage.diagnosticLogs.conversationMaxMb': 256 })).toThrow(/Unknown/);
  });

  it('falls back to defaults for invalid stored values and rejects them on write', () => {
    // risk: storage — a bad stored value must not disable or zero the budget.
    const settings = VmStorageMaintenanceSettings.fromStored({
      applicationLogsMaxMb: 'lots',
      applicationLogsMaxAgeDays: 0,
      diagnosticLogsIntervalHours: 500,
    });
    expect(settings.diagnosticLogBudgets()).toEqual(VmStorageMaintenanceSettings.defaults().diagnosticLogBudgets());
    expect(settings.diagnosticLogsIntervalMs).toBe(60 * 60 * 1000);
    expect(() => VmStorageMaintenanceSettings.validatePatch({ 'storage.diagnosticLogs.applicationMaxMb': 8 })).toThrow();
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

/** Walks a log root and returns every regular file below it with its size. */
class LogTreeSnapshot {
  constructor(private readonly root: string) {}

  files(): Map<string, number> {
    const result = new Map<string, number>();
    const walk = (directory: string): void => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) result.set(path.relative(this.root, full), fs.statSync(full).size);
      }
    };
    walk(this.root);
    return result;
  }

  segments(topic: string): string[] {
    const topicRoot = path.join(this.root, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY, topic);
    if (!fs.existsSync(topicRoot)) return [];
    return fs.readdirSync(topicRoot).map(name => path.join(topicRoot, name, `${ topic }.log`));
  }
}

describe('S5 expiry with real writers in the same log root (M1)', () => {
  it('completes and expires old allowlisted segments while other topics write beside them', async() => {
    // risk: storage — a non-allowlisted topic directory must not block the 14 d / 512 MiB budget forever.
    const logs = fixture();
    const root = logs.applicationRoot;
    // The expiry's own logger and other non-allowlisted topics write through the real Log class.
    const ownLog = new Log('vm-storage-retention', root);
    ownLog.log('expiry pass starting');
    new Log('agent-prune', root).log('prune note');
    // A topic directory left by an earlier build for a non-allowlisted topic.
    const foreignSegment = path.join(root, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY, 'threat-proxy', '2026-11-01T00-00-00-000Z-aaaaaaaa', 'threat-proxy.log');
    fs.mkdirSync(path.dirname(foreignSegment), { recursive: true });
    fs.writeFileSync(foreignSegment, 'foreign');

    // An allowlisted app log rotates by size through the real writer.
    const appLogPath = path.join(root, APP_LOG);
    const writer = new ApplicationDiagnosticLogFileWriter(appLogPath);
    const line = 'y'.repeat(1024) + '\n';
    for (let written = 0; written <= APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES; written += line.length) writer.append(line);
    writer.append(line);
    writer.close();
    const topic = APP_LOG.slice(0, -'.log'.length);
    const [oldSegment] = new LogTreeSnapshot(root).segments(topic);
    expect(oldSegment).toBeDefined();
    const old = new Date(NOW - 20 * DAY_MS);
    fs.utimesSync(oldSegment, old, old);

    const result = await new RunnerFixture(logs).run(VmStorageMaintenanceSettings.defaults());

    expect(result.tasks).toMatchObject([{ name: 'diagnostic-log-expiry', status: 'completed' }]);
    expect(fs.existsSync(oldSegment)).toBe(false);
    expect(fs.existsSync(appLogPath)).toBe(true);
    expect(fs.existsSync(foreignSegment)).toBe(true);
    expect(fs.readFileSync(ownLog.path, 'utf8')).toContain('expiry pass starting');
    expect(logs.expiredPaths()).toEqual([path.relative(root, oldSegment)]);
  });
});

describe('S5 empty leftover segment directories (N1)', () => {
  const topic = APP_LOG.slice(0, -'.log'.length);

  function topicRoot(logs: DiagnosticLogFixture): string {
    return path.join(logs.applicationRoot, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY, topic);
  }

  function segmentDirectory(logs: DiagnosticLogFixture, stamp: string): string {
    return path.join(topicRoot(logs), `${ stamp }-aaaaaaaa`);
  }

  function ageDirectory(directory: string, ageMs: number): void {
    const mtime = new Date(NOW - ageMs);
    fs.utimesSync(directory, mtime, mtime);
  }

  function writeSegment(logs: DiagnosticLogFixture, stamp: string, ageDays: number): string {
    const directory = segmentDirectory(logs, stamp);
    fs.mkdirSync(directory, { recursive: true });
    const file = logs.write(directory, APP_LOG, ageDays);
    ageDirectory(directory, ageDays * DAY_MS);
    return file;
  }

  it('removes an old empty segment directory and still expires old segments', async() => {
    // risk: storage — an empty leftover segment dir must not block expiry forever.
    const logs = fixture();
    const oldSegment = writeSegment(logs, '2026-11-20T00-00-00-000Z', 25);
    const leftover = segmentDirectory(logs, '2026-11-21T00-00-00-000Z');
    fs.mkdirSync(leftover);
    ageDirectory(leftover, 2 * 60 * 1000);
    // A reservation made seconds ago may be a rotation in progress.
    const fresh = segmentDirectory(logs, '2026-12-15T11-59-50-000Z');
    fs.mkdirSync(fresh);
    ageDirectory(fresh, 10 * 1000);

    const receipt = await logs.expiry().expire({ dryRun: false, enabled: () => true });

    expect(receipt.status).toBe('completed');
    expect(receipt.bytesFreed).toBe(64);
    expect(fs.existsSync(oldSegment)).toBe(false);
    expect(fs.existsSync(leftover)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it('keeps an old empty segment directory in a dry run without blocking', async() => {
    // risk: consent — a dry run must not rmdir anything.
    const logs = fixture();
    const leftover = segmentDirectory(logs, '2026-11-21T00-00-00-000Z');
    fs.mkdirSync(leftover, { recursive: true });
    ageDirectory(leftover, DAY_MS);

    const receipt = await logs.expiry().expire({ dryRun: true, enabled: () => true });

    expect(receipt.status).toBe('dry-run');
    expect(fs.existsSync(leftover)).toBe(true);
  });

  it('expires a new old segment on the next pass after a cancel during directory cleanup', async() => {
    // risk: storage — a pass cancelled between unlink and rmdir leaves empty dirs that used to block expiry forever.
    const logs = fixture();
    const first = writeSegment(logs, '2026-11-20T00-00-00-000Z', 20);
    const second = writeSegment(logs, '2026-11-21T00-00-00-000Z', 20);
    // Enabled until both files are unlinked, then the app quits before the batch's rmdir.
    const cancelled = await logs.expiry().expire({
      dryRun:  false,
      enabled: () => fs.existsSync(first) || fs.existsSync(second),
    });

    expect(cancelled.status).toBe('blocked');
    expect(fs.existsSync(first) || fs.existsSync(second)).toBe(false);
    expect(fs.readdirSync(path.dirname(first))).toEqual([]);
    expect(fs.readdirSync(path.dirname(second))).toEqual([]);
    // The next scheduled pass runs an hour later.
    ageDirectory(path.dirname(first), 60 * 60 * 1000);
    ageDirectory(path.dirname(second), 60 * 60 * 1000);
    const next = writeSegment(logs, '2026-11-22T00-00-00-000Z', 20);

    const receipt = await logs.expiry().expire({ dryRun: false, enabled: () => true });

    expect(receipt.status).toBe('completed');
    expect(receipt.bytesFreed).toBe(64);
    expect(fs.existsSync(next)).toBe(false);
    expect(fs.existsSync(path.dirname(first))).toBe(false);
    expect(fs.existsSync(path.dirname(second))).toBe(false);
  });
});

describe('diagnostic log writer never deletes (M2)', () => {
  it('keeps every rotated segment and every byte across size rotations and restarts', () => {
    // risk: data loss — only the gated, audited expiry task may delete app logs.
    const logs = fixture();
    const root = logs.applicationRoot;
    const appLogPath = path.join(root, APP_LOG);
    const topic = APP_LOG.slice(0, -'.log'.length);
    const line = Buffer.from('z'.repeat(4096 - 1) + '\n');
    const linesPerSegment = Math.floor(APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES / line.length);
    let totalWritten = 0;

    // Three app "restarts", each writing about two segments of output.
    for (let run = 0; run < 3; run += 1) {
      const writer = new ApplicationDiagnosticLogFileWriter(appLogPath);
      for (let index = 0; index < linesPerSegment * 2; index += 1) {
        writer.append(line);
        totalWritten += line.length;
      }
      writer.close();
    }

    const tree = new LogTreeSnapshot(root);
    const segments = tree.segments(topic);
    expect(segments.length).toBeGreaterThanOrEqual(5);
    const retainedBytes = [...tree.files()].filter(([name]) => name.endsWith(APP_LOG)).reduce((sum, [, size]) => sum + size, 0);
    expect(retainedBytes).toBe(totalWritten);
    for (const segment of segments) expect(fs.statSync(segment).size).toBeLessThanOrEqual(APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES);
  });

  it('does not rotate on a new writer\'s first write or create lock/segment dirs below the size cap', () => {
    // risk: data loss + performance — restarts must not churn history; appends must stay one write.
    const logs = fixture();
    const root = logs.applicationRoot;
    const appLogPath = path.join(root, APP_LOG);
    fs.writeFileSync(appLogPath, 'previous run\n');

    const writer = new ApplicationDiagnosticLogFileWriter(appLogPath);
    for (let index = 0; index < 100; index += 1) writer.append(`line ${ index }\n`);
    writer.close();

    expect(fs.readFileSync(appLogPath, 'utf8')).toMatch(/^previous run\nline 0\n[\s\S]*line 99\n$/);
    expect(fs.existsSync(path.join(root, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY))).toBe(false);
    expect(fs.existsSync(path.join(root, '.sulla-diagnostic-locks'))).toBe(false);
  });

  it('never rotates a non-allowlisted topic', () => {
    // risk: storage — segments of topics the expiry does not own would never be cleaned up.
    const logs = fixture();
    const filePath = path.join(logs.applicationRoot, 'vm-storage-retention.log');
    const writer = new ApplicationDiagnosticLogFileWriter(filePath);
    const line = 'q'.repeat(64 * 1024);
    for (let index = 0; index < 16; index += 1) writer.append(line);
    writer.close();

    expect(fs.statSync(filePath).size).toBe(16 * line.length);
    expect(fs.existsSync(path.join(logs.applicationRoot, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY))).toBe(false);
  });
});

class FakeLsof extends LsofCommand {
  constructor(private readonly output: LsofResult) { super() }
  override async run(): Promise<LsofResult> { return this.output }
}

describe('macOS lsof liveness (S6)', () => {
  const vanished = '/tmp/sulla-s6/.sulla-diagnostic-segments/background/seg/background.log';
  const safety = (output: LsofResult) => new ProcessDiagnosticLogPathSafety(fs, new FakeLsof(output), 'darwin');

  it('treats a path that vanished (ENOENT-only stderr) as not open', async() => {
    // risk: storage — a vanished path must not block the whole expiry pass as "unknown".
    const port = safety({ exitCode: 1, stdout: '', stderr: `lsof: status error on ${ vanished }: No such file or directory\n` });
    await expect(port.refreshOpenDescriptorSnapshots([vanished])).resolves.toBe(true);
    expect(port.hasOpenDescriptor(vanished)).toBe(false);
  });

  it('reports an open path as open and any other lsof failure as unknown', async() => {
    // risk: data loss — an unexplained lsof failure must never read as "safe to delete".
    const open = safety({ exitCode: 0, stdout: `p123\nn${ vanished }\n`, stderr: '' });
    await open.refreshOpenDescriptorSnapshots([vanished]);
    expect(open.hasOpenDescriptor(vanished)).toBe(true);

    const failed = safety({ exitCode: 1, stdout: '', stderr: 'lsof: WARNING: can\'t stat() nfs file system\n' });
    await expect(failed.refreshOpenDescriptorSnapshots([vanished])).resolves.toBe(false);
    expect(failed.hasOpenDescriptor(vanished)).toBeUndefined();

    const timedOut = safety({ exitCode: undefined, stdout: '', stderr: '' });
    await expect(timedOut.refreshOpenDescriptorSnapshots([vanished])).resolves.toBe(false);
  });
});

describe('spawnFile with a Log target (S5)', () => {
  it('resolves shortly after the child exits even if a grandchild keeps stderr open', async() => {
    // risk: availability — a helper's background grandchild must not hang the caller.
    const logs = fixture();
    const log = new Log('spawn-target', logs.applicationRoot);
    const startedAt = Date.now();

    await spawnFile('/bin/sh', ['-c', 'echo child-output >&2; (sleep 5) & exit 0'], { stdio: log });

    expect(Date.now() - startedAt).toBeLessThan(3_000);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fs.readFileSync(log.path, 'utf8')).toContain('child-output');
  });
});

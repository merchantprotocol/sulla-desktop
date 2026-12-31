// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import {
  AgentContainerRecoveryBackupRetention,
  type AgentContainerRecoveryBackupRetentionLogger,
} from '@pkg/main/agentContainerPrune/AgentContainerRecoveryBackupRetention';
import type { GuestScriptRunnerPort } from '@pkg/main/agentContainerPrune/GuestConversationWorkspaceRemover';

const NOW = Date.parse('2026-12-31T18:00:00.000Z');
const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const ROOT = '/mnt/data/sulla-agent-recovery-backups';

interface ListingEntry {
  name: string;
  path: string;
  realPath: string;
  directory: boolean;
  symlink: boolean;
  verifiedBackup: boolean;
  createdAtMs: number;
  bytes: number;
  error?: string;
}

class GuestRunner implements GuestScriptRunnerPort {
  readonly run = vi.fn(async() => JSON.stringify({ status: 'ok', entries: this.entries, failures: this.failures }));

  constructor(
    readonly entries: ListingEntry[],
    readonly failures: Array<{ name?: string; error?: string }> = [],
  ) {}
}

class BackupDiscarder {
  readonly deleted: string[] = [];
  readonly failPaths = new Set<string>();

  async discard(value: string): Promise<void> {
    if (this.failPaths.has(value)) throw new Error('injected discard failure');
    this.deleted.push(value);
  }
}

class Logger implements AgentContainerRecoveryBackupRetentionLogger {
  readonly infoMessages: string[] = [];
  readonly warnMessages: string[] = [];

  info(message: string): void { this.infoMessages.push(message) }
  warn(message: string): void { this.warnMessages.push(message) }
}

function entry(name: string, ageMs: number, bytes: number, overrides: Partial<ListingEntry> = {}): ListingEntry {
  const target = `${ ROOT }/${ name }`;

  return {
    name,
    path: target,
    realPath: target,
    directory: true,
    symlink: false,
    verifiedBackup: true,
    createdAtMs: NOW - ageMs,
    bytes,
    ...overrides,
  };
}

function fixture(entries: ListingEntry[], options: { maxAgeMs?: number; maxTotalBytes?: number; protectedAgeMs?: number } = {}) {
  const guest = new GuestRunner(entries);
  const backups = new BackupDiscarder();
  const logger = new Logger();
  const retention = new AgentContainerRecoveryBackupRetention(guest, backups, logger, {
    dataVolume: '/mnt/data',
    backupRoot: ROOT,
    maxAgeMs: options.maxAgeMs ?? 7 * DAY,
    maxTotalBytes: options.maxTotalBytes ?? 2_000,
    protectedAgeMs: options.protectedAgeMs ?? DAY,
  });

  return { retention, guest, backups, logger };
}

describe('AgentContainerRecoveryBackupRetention', () => {
  // risk: disk exhaustion — verified backups older than seven days are removed without touching younger snapshots.
  it('prunes backups past the maximum age', async() => {
    const { retention, backups } = fixture([entry('job-old-abcdef012345-1', 8 * DAY, 800), entry('job-new-abcdef012346-2', 6 * DAY, 900)]);

    const result = await retention.run({ dryRun: false, lowDisk: false, nowMs: NOW, passStartedAtMs: NOW });

    expect(backups.deleted).toEqual([`${ ROOT }/job-old-abcdef012345-1`]);
    expect(result).toMatchObject({ removedCount: 1, reclaimedBytes: 800, keptCount: 1 });
  });

  // risk: disk exhaustion — the cap must remove the oldest verified backups first and stop once under budget.
  it('prunes oldest-first until the total cap is met', async() => {
    const { retention, backups } = fixture([
      entry('job-newest-abcdef012345-3', 2 * DAY, 120),
      entry('job-middle-abcdef012346-2', 3 * DAY, 120),
      entry('job-oldest-abcdef012347-1', 4 * DAY, 120),
    ], { maxTotalBytes: 200 });

    await retention.run({ dryRun: false, lowDisk: false, nowMs: NOW, passStartedAtMs: NOW - 5_000 });

    expect(backups.deleted).toEqual([
      `${ ROOT }/job-oldest-abcdef012347-1`,
      `${ ROOT }/job-middle-abcdef012346-2`,
    ]);
  });

  // risk: recovery data loss — routine retention never deletes a backup less than 24 hours old.
  it('protects recent backups from the regular cap pass', async() => {
    const { retention, backups } = fixture([
      entry('job-recent-abcdef012345-2', HOUR, 200),
      entry('job-old-abcdef012346-1', 2 * DAY, 200),
    ], { maxTotalBytes: 200 });

    await retention.run({ dryRun: false, lowDisk: false, nowMs: NOW, passStartedAtMs: NOW - 5_000 });

    expect(backups.deleted).toEqual([`${ ROOT }/job-old-abcdef012346-1`]);
  });

  // risk: disk exhaustion — low-disk cleanup may cross the 24-hour protection but not this pass's new backup.
  it('uses the low-disk override but protects backups created during the same pass', async() => {
    const { retention, backups } = fixture([
      entry('job-same-pass-abcdef012345-3', HOUR, 150, { createdAtMs: NOW - 500 }),
      entry('job-recent-abcdef012346-2', HOUR, 150),
      entry('job-old-abcdef012347-1', 2 * DAY, 150),
    ], { maxTotalBytes: 100 });

    await retention.run({ dryRun: false, lowDisk: true, nowMs: NOW, passStartedAtMs: NOW - 1_000 });

    expect(backups.deleted).toEqual([
      `${ ROOT }/job-old-abcdef012347-1`,
      `${ ROOT }/job-recent-abcdef012346-2`,
    ]);
  });

  // risk: data loss — links, hidden staging paths, nested paths, and foreign directories are never deletion candidates.
  it('rejects symlinks, dotfiles, nested paths, and directories without our verified manifest', async() => {
    const safe = entry('job-old-abcdef012345-1', 8 * DAY, 100);
    const { retention, backups } = fixture([
      entry('job-link-abcdef012346-2', 8 * DAY, 100, { symlink: true }),
      entry('.staging-agent-abcdef012347-3', 8 * DAY, 100),
      entry('nested/child-abcdef012348-4', 8 * DAY, 100),
      entry('foreign-abcdef012349-5', 8 * DAY, 100, { verifiedBackup: false }),
      entry('../outside-abcdef012350-6', 8 * DAY, 100),
      safe,
    ]);

    const result = await retention.run({ dryRun: false, lowDisk: false, nowMs: NOW, passStartedAtMs: NOW });

    expect(backups.deleted).toEqual([safe.path]);
    expect(result.rejectedCount).toBe(5);
  });

  // risk: dry-run integrity — reporting a cleanup plan never deletes a recovery backup.
  it('reports a dry-run plan without deleting any backup', async() => {
    const { retention, backups, logger } = fixture([entry('job-old-abcdef012345-1', 8 * DAY, 800)]);

    const result = await retention.run({ dryRun: true, lowDisk: false, nowMs: NOW, passStartedAtMs: NOW });

    expect(backups.deleted).toEqual([]);
    expect(result).toMatchObject({ removedCount: 0, reclaimedBytes: 0, keptCount: 0, wouldDeleteCount: 1, wouldReclaimBytes: 800 });
    expect(logger.infoMessages.at(-1)).toContain('dry-run removed=0 reclaimedBytes=0 kept=0 wouldDelete=1 wouldReclaimBytes=800');
  });

  // risk: reaper availability — one failed backup delete is logged and does not prevent later eligible deletes.
  it('continues after an individual discard failure and logs it', async() => {
    const { retention, backups, logger } = fixture([
      entry('job-oldest-abcdef012345-1', 9 * DAY, 100),
      entry('job-next-abcdef012346-2', 8 * DAY, 100),
    ]);
    backups.failPaths.add(`${ ROOT }/job-oldest-abcdef012345-1`);

    const result = await retention.run({ dryRun: false, lowDisk: false, nowMs: NOW, passStartedAtMs: NOW });

    expect(backups.deleted).toEqual([`${ ROOT }/job-next-abcdef012346-2`]);
    expect(result).toMatchObject({ removedCount: 1, reclaimedBytes: 100, failures: 1 });
    expect(logger.warnMessages).toEqual(expect.arrayContaining([expect.stringContaining('name=job-oldest-abcdef012345-1')]));
  });

  it('handles an unparseable guest listing as a failure for the pass owner to catch', async() => {
    const guest = new GuestRunner([]);
    guest.run.mockResolvedValue('not-json');
    const retention = new AgentContainerRecoveryBackupRetention(guest, new BackupDiscarder(), new Logger(), { backupRoot: ROOT });

    await expect(retention.run({ dryRun: false, lowDisk: false, nowMs: NOW, passStartedAtMs: NOW }))
      .rejects.toThrow('invalid JSON');
  });
});

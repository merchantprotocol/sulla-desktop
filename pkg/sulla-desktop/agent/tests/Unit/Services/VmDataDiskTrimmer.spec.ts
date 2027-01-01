// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { VmDataDiskTrimmer } from '@pkg/main/agentContainerPrune/VmDataDiskTrimmer';
import type { AgentContainerPruneLogger } from '@pkg/main/agentContainerPrune/AgentContainerPruner';

function loggerHarness(): AgentContainerPruneLogger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

describe('VmDataDiskTrimmer', () => {
  // risk: disk reclamation — the only issued command must trim the fixed VM data mount, not a caller-provided path.
  it('runs fstrim against the fixed data mount on its first call with a bounded timeout', async() => {
    const guest = { run: vi.fn(async() => '') };
    const trimmer = new VmDataDiskTrimmer(guest, loggerHarness());

    await expect(trimmer.trim()).resolves.toMatchObject({ attempted: true, ran: true });

    expect(guest.run).toHaveBeenCalledWith(['fstrim', '/mnt/data'], 30_000);
  });

  // risk: accidental side effect — a dry-run must never issue a guest command.
  it('skips without calling the guest on dry-run', async() => {
    const guest = { run: vi.fn(async() => '') };
    const trimmer = new VmDataDiskTrimmer(guest, loggerHarness());

    await expect(trimmer.trim({ dryRun: true })).resolves.toEqual({ attempted: false, ran: false, skippedReason: 'dry-run' });
    expect(guest.run).not.toHaveBeenCalled();
  });

  // risk: resource churn — normal passes are throttled and become eligible again at the interval boundary.
  it('throttles normal calls until minIntervalMs has elapsed', async() => {
    let now = 1_000;
    const guest = { run: vi.fn(async() => '') };
    const trimmer = new VmDataDiskTrimmer(guest, loggerHarness(), { minIntervalMs: 1_000, now: () => now });

    await trimmer.trim();
    now += 999;
    await expect(trimmer.trim()).resolves.toMatchObject({ attempted: false, skippedReason: 'throttled' });
    expect(guest.run).toHaveBeenCalledTimes(1);
    now += 1;
    await expect(trimmer.trim()).resolves.toMatchObject({ attempted: true, ran: true });
    expect(guest.run).toHaveBeenCalledTimes(2);
  });

  // risk: low-space recovery — pressure work gets a short cooldown instead of waiting the normal 15 minutes.
  it('allows low-disk calls after the short pressure cooldown', async() => {
    let now = 1_000;
    const guest = { run: vi.fn(async() => '') };
    const trimmer = new VmDataDiskTrimmer(guest, loggerHarness(), {
      minIntervalMs: 15 * 60 * 1_000,
      pressureCooldownMs: 2 * 60 * 1_000,
      now: () => now,
    });

    await trimmer.trim();
    now += 2 * 60 * 1_000 - 1;
    await expect(trimmer.trim({ lowDisk: true })).resolves.toMatchObject({ attempted: false, skippedReason: 'throttled' });
    now += 1;
    await expect(trimmer.trim({ lowDisk: true })).resolves.toMatchObject({ attempted: true, ran: true });
    expect(guest.run).toHaveBeenCalledTimes(2);
  });

  // risk: low-space recovery — an explicit force is reserved for an operator-level bypass of the throttle.
  it('allows force to bypass the throttle', async() => {
    const guest = { run: vi.fn(async() => '') };
    const trimmer = new VmDataDiskTrimmer(guest, loggerHarness(), { now: () => 1_000 });

    await trimmer.trim();
    await expect(trimmer.trim({ force: true })).resolves.toMatchObject({ attempted: true, ran: true });
    expect(guest.run).toHaveBeenCalledTimes(2);
  });

  // risk: command overlap — concurrent maintenance passes must not start overlapping fstrim processes.
  it('skips a second request while the first command is in flight', async() => {
    let finish: (() => void) | undefined;
    const guest = { run: vi.fn(() => new Promise<string>(resolve => { finish = () => resolve(''); })) };
    const trimmer = new VmDataDiskTrimmer(guest, loggerHarness());

    const first = trimmer.trim();
    await Promise.resolve();
    await expect(trimmer.trim({ force: true })).resolves.toEqual({ attempted: false, ran: false, skippedReason: 'in-flight' });
    expect(guest.run).toHaveBeenCalledTimes(1);
    finish?.();
    await expect(first).resolves.toMatchObject({ attempted: true, ran: true });
  });

  // risk: prune reliability — guest command failures are recorded but never escape the maintenance boundary.
  it('returns a structured failure and warns when fstrim fails', async() => {
    const logger = loggerHarness();
    const guest = { run: vi.fn(async() => { throw new Error('guest command failed'); }) };
    const trimmer = new VmDataDiskTrimmer(guest, logger);

    await expect(trimmer.trim()).resolves.toMatchObject({ attempted: true, ran: false, error: 'Error: guest command failed' });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('VM data-disk fstrim failed'));
  });

  // risk: prune reliability — the executor's bounded timeout path must also be a non-fatal trim result.
  it('returns a structured failure when the bounded guest command times out', async() => {
    const logger = loggerHarness();
    const guest = { run: vi.fn(async() => { throw new Error('command timed out'); }) };
    const trimmer = new VmDataDiskTrimmer(guest, logger);

    await expect(trimmer.trim()).resolves.toMatchObject({ attempted: true, ran: false, error: 'Error: command timed out' });
    expect(guest.run).toHaveBeenCalledWith(['fstrim', '/mnt/data'], 30_000);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('command timed out'));
  });
});

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { DataDiskHealthParser } from '@pkg/backend/sullaRuntime/DataDiskHealthService';

import { AGENT_LAUNCH_DISK_FLOOR_BYTES, waitForDiskFloor } from '../../../services/AgentLaunchDiskFloor';

const GB = 1_000_000_000;
const dfOutput = (freeBytes: number) => {
  const totalKiB = 10_000_000;
  const freeKiB = Math.floor(freeBytes / 1024);
  return `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 ${ totalKiB } ${ totalKiB - freeKiB } ${ freeKiB } 80% /mnt/data`;
};

describe('AgentLaunchDiskFloor', () => {
  // risk: resource exhaustion — equality at the decimal floor must admit launch; df -k cannot represent this byte value.
  it('returns immediately when free space equals the decimal floor', async() => {
    const parseDfOutput = vi.spyOn(DataDiskHealthParser.prototype, 'parseDfOutput')
      .mockReturnValueOnce({ state: 'ok', totalBytes: 30_000_000_000, freeBytes: AGENT_LAUNCH_DISK_FLOOR_BYTES, percentFree: 10 })
      .mockReturnValue({ state: 'ok', totalBytes: 30_000_000_000, freeBytes: AGENT_LAUNCH_DISK_FLOOR_BYTES + 1, percentFree: 10 });
    const execGuest = vi.fn(async() => dfOutput(AGENT_LAUNCH_DISK_FLOOR_BYTES));
    const sleep = vi.fn(async() => {});
    const onWaiting = vi.fn();

    try {
      await waitForDiskFloor(undefined, onWaiting, { execGuest, sleep });

      expect(execGuest).toHaveBeenCalledExactlyOnceWith(['df', '-P', '-k', '/mnt/data'], expect.any(AbortSignal));
      expect(sleep).not.toHaveBeenCalled();
      expect(onWaiting).not.toHaveBeenCalled();
    } finally {
      parseDfOutput.mockRestore();
    }
  });

  // risk: false launch blocking — the nearest representable df row above decimal 3 GB must not delay a launch.
  it.each([['nearest KiB above decimal 3 GB', 3_000_000_512], ['well above the floor', 4 * GB]] as const)('returns immediately %s', async(_label, freeBytes) => {
    const execGuest = vi.fn(async() => dfOutput(freeBytes));
    const sleep = vi.fn(async() => {});
    const onWaiting = vi.fn();
    await waitForDiskFloor(undefined, onWaiting, { execGuest, sleep });

    expect(execGuest).toHaveBeenCalledExactlyOnceWith(['df', '-P', '-k', '/mnt/data'], expect.any(AbortSignal));
    expect(sleep).not.toHaveBeenCalled();
    expect(onWaiting).not.toHaveBeenCalled();
  });

  // risk: resource exhaustion — low disk must keep waiting, report the current free space, then recover without relaunching.
  it('rechecks after low disk and continues once space recovers', async() => {
    const execGuest = vi.fn().mockResolvedValueOnce(dfOutput(2_999_999_488)).mockResolvedValueOnce(dfOutput(3_000_000_512));
    const sleep = vi.fn(async() => {});
    const onWaiting = vi.fn();

    await waitForDiskFloor(undefined, onWaiting, { execGuest, sleep, random: () => 0 });

    expect(execGuest).toHaveBeenCalledTimes(2);
    expect(execGuest).toHaveBeenNthCalledWith(1, ['df', '-P', '-k', '/mnt/data'], expect.any(AbortSignal));
    expect(sleep).toHaveBeenCalledExactlyOnceWith(10_000, undefined);
    expect(onWaiting).toHaveBeenCalledExactlyOnceWith('waiting: low disk, 2.9 GB free, need 3 GB');
  });

  // risk: cancellation — an abort during the bounded retry sleep must not trigger another probe or continue provisioning.
  it('stops while waiting when the launch signal aborts', async() => {
    const controller = new AbortController();
    const execGuest = vi.fn(async() => dfOutput(2 * GB));
    const sleep = vi.fn((_ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
      signal?.addEventListener('abort', () => resolve(), { once: true });
    }));
    const warning = vi.fn();
    const operation = waitForDiskFloor(controller.signal, vi.fn(), { execGuest, sleep, warn: warning });

    await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(1));
    controller.abort();
    await operation;

    expect(execGuest).toHaveBeenCalledExactlyOnceWith(['df', '-P', '-k', '/mnt/data'], expect.any(AbortSignal));
    expect(warning).not.toHaveBeenCalled();
  });

  // risk: cancellation — a cancelled guest df probe is not misclassified as a fail-open disk-read error.
  it('does not fail open or log when the guest probe is aborted', async() => {
    const controller = new AbortController();
    const execGuest = vi.fn((_args: string[], signal: AbortSignal) => new Promise<string>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const warning = vi.fn();
    const operation = waitForDiskFloor(controller.signal, vi.fn(), { execGuest, warn: warning });

    await vi.waitFor(() => expect(execGuest).toHaveBeenCalledTimes(1));
    controller.abort();
    await operation;

    expect(warning).not.toHaveBeenCalled();
  });

  // risk: availability — a failed disk read must warn and fail open unless cancellation is active.
  it('logs and allows launch when the guest df query fails', async() => {
    const execGuest = vi.fn(async() => { throw new Error('guest unavailable'); });
    const sleep = vi.fn(async() => {});
    const warning = vi.fn();

    await waitForDiskFloor(undefined, vi.fn(), { execGuest, sleep, warn: warning });

    expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Data disk probe failed; allowing agent launch: guest unavailable'));
    expect(sleep).not.toHaveBeenCalled();
  });
});

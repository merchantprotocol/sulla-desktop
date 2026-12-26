// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentLaunchDiskPressureNotice } from '../../../services/AgentLaunchDiskPressureNotice';

const dfOutput = (totalKiB: number, freeKiB: number) =>
  `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 ${ totalKiB } ${ totalKiB - freeKiB } ${ freeKiB } 90% /mnt/data`;

describe('AgentLaunchDiskPressureNotice', () => {
  it('never holds the launch, even when the disk probe never answers', () => {
    const execGuest = vi.fn(() => new Promise<string>(() => undefined));
    const notice = new AgentLaunchDiskPressureNotice({ execGuest, warn: vi.fn() });

    expect(notice.notice()).toBeUndefined();
    expect(execGuest).toHaveBeenCalledTimes(1);
  });

  it('warns and kicks the existing cleanup when the data disk is low, rate limiting repeat kicks', async() => {
    const warn = vi.fn();
    const kickCleanup = vi.fn(async() => undefined);
    const notice = new AgentLaunchDiskPressureNotice({ execGuest: async() => dfOutput(30_000_000, 1_000_000), warn, kickCleanup, now: () => 0 });

    await notice.check();
    await notice.check();

    expect(warn).toHaveBeenCalledTimes(2);
    expect(kickCleanup).toHaveBeenCalledTimes(1);
  });

  it('stays silent when the disk has room or the probe fails', async() => {
    const warn = vi.fn();
    const kickCleanup = vi.fn(async() => undefined);
    await new AgentLaunchDiskPressureNotice({ execGuest: async() => dfOutput(30_000_000, 20_000_000), warn, kickCleanup }).check();
    await new AgentLaunchDiskPressureNotice({ execGuest: async() => { throw new Error('vm down') }, warn, kickCleanup }).check();

    expect(warn).not.toHaveBeenCalled();
    expect(kickCleanup).not.toHaveBeenCalled();
  });
});

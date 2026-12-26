// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { DATA_DISK_MOUNT_PATH, DATA_DISK_WARNING_THRESHOLD_FREE_BYTES, DATA_DISK_WARNING_THRESHOLD_PERCENT, DataDiskHealthParser, DataDiskHealthService } from './DataDiskHealthService';

describe('DataDiskHealthParser', () => {
  const parser = new DataDiskHealthParser();

  // risk: data accuracy — GNU df's POSIX block-count column must report the mounted VM data disk, not the root filesystem.
  it('parses GNU df output in KiB and exposes free bytes and percentage', () => {
    const status = parser.parseDfOutput([
      'Filesystem 1024-blocks Used Available Capacity Mounted on',
      '/dev/vda1 100000 90000 10000 90% /mnt/data',
    ].join('\n'));

    expect(status).toEqual({ state: 'ok', totalBytes: 102400000, freeBytes: 10240000, percentFree: 10 });
  });

  // risk: resource exhaustion — Docker's data-root may be a directory under a mount point, so probe the filesystem containing it.
  it('parses the filesystem that contains a queried Docker data-root path', () => {
    const status = parser.parseDfOutput(
      'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 100000 90000 10000 90% /mnt/data',
      '/mnt/data/sulla/runtime/docker',
    );

    expect(status).toMatchObject({ state: 'ok', totalBytes: 102400000, freeBytes: 10240000 });
  });

  // risk: resource exhaustion — Docker or /mnt/data may live on a parent filesystem instead of a dedicated mount.
  it('uses the most specific parent mount that contains the queried path', () => {
    const rootFilesystem = parser.parseDfOutput(
      'Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/root 100000 90000 10000 90% /',
      '/var/lib/docker',
    );
    const parentFilesystem = parser.parseDfOutput(
      'Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/root 200000 100000 100000 50% /\n/dev/mnt 100000 60000 40000 60% /mnt',
      '/mnt/data',
    );

    expect(rootFilesystem).toMatchObject({ state: 'ok', totalBytes: 102400000, freeBytes: 10240000 });
    expect(parentFilesystem).toMatchObject({ state: 'ok', totalBytes: 102400000, freeBytes: 40960000 });
  });

  // risk: warning accuracy — BusyBox df uses a different header but the same KiB accounting and must not hide low space.
  it('parses BusyBox df output and returns a warning below the threshold', () => {
    const status = parser.parseDfOutput([
      'Filesystem 1K-blocks Used Available Use% Mounted on',
      '/dev/vda1 100000 90100 9900 91% /mnt/data',
    ].join('\n'));

    expect(status).toEqual({ state: 'warning', totalBytes: 102400000, freeBytes: 10137600, percentFree: 9.9 });
  });

  // risk: warning accuracy — exactly 10% is healthy, while any value below it must be surfaced as a warning.
  it('treats exactly 10% as okay and 9.9% as warning', () => {
    const atThreshold = parser.parseDfOutput('Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/vda1 1000 900 100 90% /mnt/data');
    const belowThreshold = parser.parseDfOutput('Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/vda1 1000 901 99 91% /mnt/data');

    expect(DATA_DISK_WARNING_THRESHOLD_PERCENT).toBe(10);
    expect(atThreshold).toMatchObject({ state: 'ok', percentFree: 10 });
    expect(belowThreshold).toMatchObject({ state: 'warning', percentFree: 9.9 });
  });

  // risk: false OK — absent mounts, malformed rows, and zero-sized filesystems must remain unknown.
  it('returns unknown for missing, malformed, and zero-total data', () => {
    const header = 'Filesystem 1K-blocks Used Available Use% Mounted on';

    expect(parser.parseDfOutput('').state).toBe('unknown');
    expect(parser.parseDfOutput(undefined as any).state).toBe('unknown');
    expect(parser.parseDfOutput(`${ header }\n/dev/vda1 1000 900 100 90% /other`).state).toBe('unknown');
    expect(parser.parseDfOutput(`${ header }\n/dev/vda1 1000 900 nope 90% /mnt/data`).state).toBe('unknown');
    expect(parser.parseDfOutput(`${ header }\n/dev/vda1 0 0 0 0% /mnt/data`).state).toBe('unknown');
    expect(parser.parseDfOutput(`${ header }\n/dev/vda1 1000 0 1001 0% /mnt/data`).state).toBe('unknown');
  });

  // risk: false OK — without df's capacity column, later fields must not be mistaken for valid usage data.
  it('returns unknown when the capacity column is missing', () => {
    const status = parser.parseDfOutput('Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/vda1 1000 800 200 /mnt/data');

    expect(status.state).toBe('unknown');
  });

  // risk: false OK — malformed used counts must not be ignored when total and available look healthy.
  it('returns unknown when the used count is not an integer', () => {
    const status = parser.parseDfOutput('Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/vda1 1000 nope 200 80% /mnt/data');

    expect(status.state).toBe('unknown');
  });

  // risk: false OK — used plus available may include reserved-block slack, but not exceed the 5% allowance.
  it('returns unknown when used plus available exceeds total by more than reserved-block slack', () => {
    const status = parser.parseDfOutput('Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/vda1 1000 1000 51 100% /mnt/data');

    expect(status.state).toBe('unknown');
  });

  // risk: false unknown — df accounting may exceed total slightly while remaining within reserved-block slack.
  it('accepts used plus available at the 5% reserved-block slack limit', () => {
    const status = parser.parseDfOutput('Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/vda1 1000 1000 50 100% /mnt/data');

    expect(status).toMatchObject({ state: 'warning', totalBytes: 1024000, freeBytes: 51200 });
  });
});

describe('DataDiskHealthService', () => {
  // risk: wrong-volume reporting — the tray must query /mnt/data through the VM executor and expose the resulting warning.
  it('reads the guest data-disk mount and returns its warning status', async() => {
    const execCommand = vi.fn(async() => 'Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/vda1 100000 90500 9500 91% /mnt/data');
    const service = new DataDiskHealthService({ execCommand } as any);

    const status = await service.read();

    expect(execCommand).toHaveBeenCalledWith({ capture: true, expectFailure: true }, 'df', '-P', '-k', DATA_DISK_MOUNT_PATH);
    expect(status).toMatchObject({ state: 'warning', percentFree: 9.5 });
  });

  // risk: platform outage — a large disk can be below 10% used-free warning while already under the 8 GiB recovery threshold.
  it('warns when absolute free space falls below the reaper threshold even above 10% free', () => {
    const status = new DataDiskHealthParser().parseDfOutput(
      'Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/vda 66000000 58300000 7700000 89% /mnt/data',
    );

    expect(DATA_DISK_WARNING_THRESHOLD_FREE_BYTES).toBe(8 * 1024 ** 3);
    expect(status).toMatchObject({ state: 'warning' });
    expect(status.percentFree).toBeGreaterThan(DATA_DISK_WARNING_THRESHOLD_PERCENT);
    expect(status.freeBytes).toBeLessThan(DATA_DISK_WARNING_THRESHOLD_FREE_BYTES);
  });

  // risk: false OK — a guest command failure must never turn into a healthy status or crash the tray panel.
  it('returns unknown when guest filesystem statistics cannot be read', async() => {
    const execCommand = vi.fn(async() => { throw new Error('guest unavailable'); });
    const service = new DataDiskHealthService({ execCommand } as any);

    await expect(service.read()).resolves.toEqual(DataDiskHealthParser.unknown());
  });
});

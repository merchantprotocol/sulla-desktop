// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { VMExecutor } from '@pkg/backend/backend';

export const DATA_DISK_MOUNT_PATH = '/mnt/data';
export const DATA_DISK_WARNING_THRESHOLD_PERCENT = 10;
/** The default agent-reaper pressure threshold, surfaced through the tray's existing disk-health status. */
export const DATA_DISK_WARNING_THRESHOLD_FREE_BYTES = 8 * 1024 ** 3;

export type DataDiskHealthState = 'ok' | 'warning' | 'unknown';

export interface DataDiskHealthStatus {
  state:       DataDiskHealthState;
  totalBytes:  number | null;
  freeBytes:   number | null;
  percentFree: number | null;
}

/** Parses the portable KiB columns emitted by GNU df and BusyBox df. */
export class DataDiskHealthParser {
  static unknown(): DataDiskHealthStatus {
    return { state: 'unknown', totalBytes: null, freeBytes: null, percentFree: null };
  }

  parseDfOutput(output: string, queriedPath = DATA_DISK_MOUNT_PATH): DataDiskHealthStatus {
    if (typeof output !== 'string' || !output.trim()) {
      return DataDiskHealthParser.unknown();
    }

    const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const header = lines[0] ?? '';

    if (!/^Filesystem\s+(?:1K-blocks|1024-blocks)\s+Used\s+Available\s+(?:Capacity|Use%)\s+Mounted\s+on$/i.test(header)) {
      return DataDiskHealthParser.unknown();
    }

    if (typeof queriedPath !== 'string' || !queriedPath.startsWith('/') || /[\r\n\0]/.test(queriedPath)) {
      return DataDiskHealthParser.unknown();
    }

    const selectedRow = lines.slice(1)
      .map(line => ({ line, mount: line.split(/\s+/).at(-1) ?? '' }))
      .filter(({ mount }) => queriedPath === mount ||
        (mount === '/' ? queriedPath.startsWith('/') : queriedPath.startsWith(`${ mount }/`)))
      .sort((left, right) => right.mount.length - left.mount.length)[0];

    if (!selectedRow) {
      return DataDiskHealthParser.unknown();
    }

    const columns = selectedRow.line.split(/\s+/);
    if (columns.length !== 6 || columns[0] === '' || columns[5] !== selectedRow.mount) {
      return DataDiskHealthParser.unknown();
    }

    const [filesystem, totalText, usedText, availableText, capacityText] = columns;
    const capacityMatch = capacityText.match(/^(\d+)%$/);
    const totalKiB = DataDiskHealthParser.parseNonNegativeInteger(totalText);
    const usedKiB = DataDiskHealthParser.parseNonNegativeInteger(usedText);
    const freeKiB = DataDiskHealthParser.parseNonNegativeInteger(availableText);
    const capacityPercent = DataDiskHealthParser.parseNonNegativeInteger(capacityMatch?.[1]);

    if (!filesystem || totalKiB === undefined || usedKiB === undefined || freeKiB === undefined || capacityPercent === undefined) {
      return DataDiskHealthParser.unknown();
    }

    // df's accounting can include reserved-block slack, but larger mismatches are malformed.
    if ((BigInt(usedKiB) + BigInt(freeKiB)) * BigInt(20) > BigInt(totalKiB) * BigInt(21)) {
      return DataDiskHealthParser.unknown();
    }

    return this.fromBytes(totalKiB * 1024, freeKiB * 1024);
  }

  private fromBytes(totalBytes: number, freeBytes: number): DataDiskHealthStatus {
    if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 || !Number.isSafeInteger(freeBytes) || freeBytes < 0 || freeBytes > totalBytes) {
      return DataDiskHealthParser.unknown();
    }

    const percentFree = freeBytes / totalBytes * 100;

    return {
      state: percentFree < DATA_DISK_WARNING_THRESHOLD_PERCENT || freeBytes < DATA_DISK_WARNING_THRESHOLD_FREE_BYTES ? 'warning' : 'ok',
      totalBytes,
      freeBytes,
      percentFree,
    };
  }

  private static parseNonNegativeInteger(value: string | undefined): number | undefined {
    if (!value || !/^\d+$/.test(value)) {
      return undefined;
    }

    const parsed = Number(value);

    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
}

/** Reads only the VM data-disk mount through the already-running guest executor. */
export class DataDiskHealthService {
  constructor(
    private readonly guest: Pick<VMExecutor, 'execCommand'>,
    private readonly parser = new DataDiskHealthParser(),
  ) {}

  async read(mountPath = DATA_DISK_MOUNT_PATH): Promise<DataDiskHealthStatus> {
    try {
      // `-k` keeps GNU and BusyBox output in 1024-byte units without relying on GNU-only --block-size.
      const output = await this.guest.execCommand(
        { capture: true, expectFailure: true },
        'df', '-P', '-k', mountPath,
      );

      return this.parser.parseDfOutput(output, mountPath);
    } catch {
      return DataDiskHealthParser.unknown();
    }
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export const DATA_DISK_MOUNT_PATH = '/mnt/data';
export const DATA_DISK_WARNING_THRESHOLD_PERCENT = 10;

interface DataDiskHealthGuest {
  execCommand(options: { capture: true; expectFailure?: boolean; signal?: AbortSignal }, ...command: string[]): Promise<string>;
}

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

  parseDfOutput(output: string): DataDiskHealthStatus {
    if (typeof output !== 'string' || !output.trim()) {
      return DataDiskHealthParser.unknown();
    }

    const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const header = lines[0] ?? '';

    if (!/^Filesystem\s+(?:1K-blocks|1024-blocks)\s+Used\s+Available\s+(?:Capacity|Use%)\s+Mounted\s+on$/i.test(header)) {
      return DataDiskHealthParser.unknown();
    }

    const row = lines.slice(1).find(line => line.split(/\s+/).at(-1) === DATA_DISK_MOUNT_PATH);

    if (!row) {
      return DataDiskHealthParser.unknown();
    }

    const columns = row.split(/\s+/);
    if (columns.length !== 6 || columns[0] === '' || columns[5] !== DATA_DISK_MOUNT_PATH) {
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
      state: percentFree < DATA_DISK_WARNING_THRESHOLD_PERCENT ? 'warning' : 'ok',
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
    private readonly guest: DataDiskHealthGuest,
    private readonly parser = new DataDiskHealthParser(),
  ) {}

  async read(signal?: AbortSignal): Promise<DataDiskHealthStatus> {
    try {
      // `-k` keeps GNU and BusyBox output in 1024-byte units without relying on GNU-only --block-size.
      const output = await this.guest.execCommand(
        { capture: true, expectFailure: true, ...(signal ? { signal } : {}) },
        'df', '-P', '-k', DATA_DISK_MOUNT_PATH,
      );

      return this.parser.parseDfOutput(output);
    } catch {
      return DataDiskHealthParser.unknown();
    }
  }
}

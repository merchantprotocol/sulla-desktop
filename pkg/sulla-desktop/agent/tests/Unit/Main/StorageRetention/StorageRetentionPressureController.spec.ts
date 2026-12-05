// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import type { StorageRetentionDiskSnapshot } from '@pkg/main/storageRetention/StorageRetentionContracts';
import { StorageRetentionPressureController } from '@pkg/main/storageRetention/StorageRetentionPressureController';

const GiB = 1024 * 1024 * 1024;

function disk(usedPercent: number): StorageRetentionDiskSnapshot {
  const totalBytes = 100 * GiB;
  const freeBytes = totalBytes * (100 - usedPercent) / 100;
  return { status: 'measured', totalBytes, freeBytes, usedPercent };
}

describe('StorageRetentionPressureController', () => {
  it('escalates at 80/90/95 percent and requires two recovery samples', () => {
    // risk: data safety — only measured thresholds may trigger automatic pressure runs.
    const controller = new StorageRetentionPressureController(0, 2 * GiB, 2);
    const time = Date.parse('2026-12-04T00:00:00.000Z');

    expect(controller.observe(disk(80), time).tier).toBe('80');
    expect(controller.observe(disk(90), time + 1).tier).toBe('90');
    expect(controller.observe(disk(95), time + 2).tier).toBe('95');
    expect(controller.observe(disk(75), time + 3).tier).toBe('95');
    expect(controller.observe(disk(75), time + 4).tier).toBe('normal');
  });
});

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFile } from 'node:child_process';

/** The kernel's most recent sleep, as wall-clock epoch milliseconds. */
export interface SystemSleepWindow {
  sleptAtMs: number;
  wokeAtMs: number;
}

export interface SystemSleepWindowSource {
  /** The latest sleep the OS recorded, or null when it can't be read. */
  lastSleepWindow(): Promise<SystemSleepWindow | null>;
}

export type FileRunner = (file: string, args: string[]) => Promise<string>;

/**
 * Reads kern.sleeptime / kern.waketime on macOS. Unlike Electron's powerMonitor,
 * these move on every Maintenance Sleep and DarkWake too, which is exactly when
 * an unattended Mac freezes the main process for 30-70 s at a time.
 */
export class DarwinSysctlSleepWindowSource implements SystemSleepWindowSource {
  static readonly SYSCTL_PATH = '/usr/sbin/sysctl';
  static readonly TIMEOUT_MS = 2_000;

  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly runFile: FileRunner = (file, args) => new Promise((resolve, reject) => {
      execFile(file, args, { timeout: DarwinSysctlSleepWindowSource.TIMEOUT_MS }, (error, stdout) => {
        if (error) reject(error);
        else resolve(String(stdout));
      });
    }),
  ) {}

  async lastSleepWindow(): Promise<SystemSleepWindow | null> {
    if (this.platform !== 'darwin') return null;
    try {
      return DarwinSysctlSleepWindowSource.parse(await this.runFile(DarwinSysctlSleepWindowSource.SYSCTL_PATH, ['-n', 'kern.sleeptime', 'kern.waketime']));
    } catch {
      return null;
    }
  }

  /** Parses two `{ sec = N, usec = N } <date>` lines: sleeptime first, then waketime. */
  static parse(text: string): SystemSleepWindow | null {
    const stamps = [...text.matchAll(/sec\s*=\s*(\d+),\s*usec\s*=\s*(\d+)/g)]
      .map(match => Number(match[1]) * 1000 + Math.floor(Number(match[2]) / 1000));

    if (stamps.length < 2 || stamps.some(stamp => !Number.isFinite(stamp) || stamp <= 0)) return null;

    return { sleptAtMs: stamps[0], wokeAtMs: stamps[1] };
  }
}

export type MainStallCause = 'system-sleep' | 'main-thread';

export interface ClassifiedMainStall {
  startMs: number;
  endMs: number;
  /** How much longer than expected the main loop went without running a timer. */
  gapMs: number;
  cause: MainStallCause;
  /** Part of the stall the machine spent asleep (0 for a real main-thread block). */
  sleptMs: number;
}

/** Decides whether a main-process stall was the Mac sleeping or JavaScript blocking the loop. */
export class SystemSleepStallClassifier {
  /** Allows for sysctl's second-level clock rounding on the sleep edge. */
  static readonly EDGE_TOLERANCE_MS = 1_000;

  constructor(private readonly source: SystemSleepWindowSource) {}

  async classify(startMs: number, endMs: number, gapMs: number): Promise<ClassifiedMainStall> {
    const window = await this.source.lastSleepWindow();
    const sleptMs = window ? this.overlapMs(window, startMs, endMs) : 0;

    return { startMs, endMs, gapMs, cause: sleptMs > 0 ? 'system-sleep' : 'main-thread', sleptMs };
  }

  private overlapMs(window: SystemSleepWindow, startMs: number, endMs: number): number {
    const tolerance = SystemSleepStallClassifier.EDGE_TOLERANCE_MS;

    if (window.wokeAtMs < window.sleptAtMs) return 0;
    if (window.sleptAtMs < startMs - tolerance || window.sleptAtMs > endMs) return 0;

    return Math.max(0, Math.min(window.wokeAtMs, endMs) - Math.max(window.sleptAtMs, startMs));
  }
}

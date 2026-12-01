// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type BatteryPresence = 'present' | 'absent' | 'unknown';

export interface BatteryPresenceSource {
  detect(): Promise<BatteryPresence>;
}

export interface PowerCommandRunner {
  run(command: string, args: string[], timeoutMs: number): Promise<string>;
}

/**
 * Tells a desktop Mac (iMac, Mac mini, Mac Studio, Mac Pro) from a laptop with
 * `pmset -g batt`. A laptop lists an `InternalBattery`; a desktop reports only
 * AC (or a UPS). Anything else, including a failed or slow command or a
 * non-macOS host, is 'unknown' so callers can fall back safely.
 */
export class PmsetBatteryPresenceDetector implements BatteryPresenceSource {
  static readonly TIMEOUT_MS = 3_000;

  constructor(
    private readonly runner: PowerCommandRunner,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  async detect(): Promise<BatteryPresence> {
    if (this.platform !== 'darwin') return 'unknown';
    try {
      return this.parse(await this.runner.run('/usr/bin/pmset', ['-g', 'batt'], PmsetBatteryPresenceDetector.TIMEOUT_MS));
    } catch {
      return 'unknown';
    }
  }

  parse(output: string): BatteryPresence {
    if (/InternalBattery/i.test(output)) return 'present';
    if (/drawing from '(AC|UPS) Power'/i.test(output)) return 'absent';
    return 'unknown';
  }
}

export class ExecFilePowerCommandRunner implements PowerCommandRunner {
  run(command: string, args: string[], timeoutMs: number): Promise<string> {
    const { execFile } = require('child_process') as typeof import('child_process');

    return new Promise((resolve, reject) => {
      execFile(command, args, { timeout: timeoutMs, encoding: 'utf8' }, (error, stdout) => {
        if (error) reject(error);
        else resolve(String(stdout));
      });
    });
  }
}

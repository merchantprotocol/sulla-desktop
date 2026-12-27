// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { PerfLogReader } from '../perf-report.mjs';

/** The fields of one `[TurnTiming]` perf.log record (agent/services/TurnTiming.ts `finish`) the harness reads. */
export interface TurnTimingRecord {
  runId:              string;
  surface:            string;
  provider:           string;
  model:              string | null;
  outcome:            string;
  threadId:           string;
  jobId:              string | null;
  taskIndex:          number | null;
  startedAtMs:        number;
  queueWaitMs:        number | null;
  preModelMs:         number | null;
  firstVisibleTextMs: number | null;
  totalMs:            number;
  providerRequests:   { startMs: number; firstByteMs: number | null; firstTextMs: number | null }[];
}

/**
 * Tails the app's perf.log for `[TurnTiming]` records, reusing the existing
 * validator in scripts/perf-report.mjs. Inside the VM the Mac's log dir is
 * visible at /Users/<user>/Library/Logs/sulla-desktop/ (root-only files, so
 * run the harness as root). A rotated (shrunk) file is re-read from 0.
 */
export class PerfLogTurnSource {
  private offset = 0;
  private readonly reader = new PerfLogReader();

  constructor(readonly filePath: string, private readonly files: typeof fs = fs) {}

  /** `--perf-log` wins; else the single /Users/<user>/Library/Logs/sulla-desktop/perf.log the VM can see. */
  static discover(explicit: string | null, files: typeof fs = fs): PerfLogTurnSource {
    if (explicit) return new PerfLogTurnSource(explicit, files);
    const users = files.existsSync('/Users') ? files.readdirSync('/Users') : [];
    const candidates = users.map(user => path.join('/Users', user, 'Library', 'Logs', 'sulla-desktop', 'perf.log')).filter(file => files.existsSync(file));
    if (candidates.length !== 1) {
      throw new Error(`Found ${ candidates.length } perf.log candidates under /Users/*/Library/Logs/sulla-desktop; pass --perf-log <path>`);
    }
    return new PerfLogTurnSource(candidates[0], files);
  }

  /** Skips everything already in the log; only turns that start after this are read. */
  markEnd(): void {
    this.offset = this.size();
  }

  /** New, valid TurnTiming records since the last read. */
  readNew(): TurnTimingRecord[] {
    const size = this.size();
    if (size < this.offset) this.offset = 0;
    if (size === this.offset) return [];
    const length = size - this.offset;
    const buffer = Buffer.alloc(length);
    const fd = this.files.openSync(this.filePath, 'r');
    try {
      this.files.readSync(fd, buffer, 0, length, this.offset);
    } finally {
      this.files.closeSync(fd);
    }
    const text = buffer.toString('utf8');
    // Keep a trailing partial line for the next read.
    const lastNewline = text.lastIndexOf('\n');
    if (lastNewline < 0) return [];
    this.offset += Buffer.byteLength(text.slice(0, lastNewline + 1));
    return this.reader.parseLines(text.slice(0, lastNewline).split(/\r?\n/)).turns as TurnTimingRecord[];
  }

  private size(): number {
    return this.files.statSync(this.filePath).size;
  }
}

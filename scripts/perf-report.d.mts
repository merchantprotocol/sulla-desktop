// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Result of parsing perf.log lines. Records are untyped; callers narrow them. */
export interface PerfLogParseResult {
  turns:         unknown[];
  bridgeTimings: unknown[];
  skippedLines:  number;
  ignoredLines:  number;
}

export declare class PerfLogReader {
  constructor(options?: { readFile?: (filePath: string, encoding: 'utf8') => string });
  read(filePath: string): PerfLogParseResult;
  parseLines(lines: string[]): PerfLogParseResult;
}

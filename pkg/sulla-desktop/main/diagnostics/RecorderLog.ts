// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'fs';
import path from 'path';

/**
 * Small persistent NDJSON log for reset diagnostics.
 *
 * The two files are each capped at 2.4 MB (4.8 MB total). Writes are kept
 * synchronous and append-only so suspend/quit can fsync the exact log fd.
 */
export class RecorderLog {
  private readonly fileLimitBytes = 2_400_000;
  private readonly currentPath: string;
  private readonly previousPath: string;
  private fileDescriptor: number | null = null;
  private currentBytes = 0;
  private lastSyncAt: number;

  constructor(
    directory: string,
    private readonly now: () => number = Date.now,
  ) {
    const recorderDirectory = path.join(directory, 'recorder');
    this.currentPath = path.join(recorderDirectory, 'resource-recorder.ndjson');
    this.previousPath = path.join(recorderDirectory, 'resource-recorder.1.ndjson');
    this.lastSyncAt = this.now();
    this.openCurrent();
  }

  /** Paths owned by this logger, for exclusion from its own write accounting. */
  ownedPaths(): string[] {
    return [this.currentPath, this.previousPath];
  }

  write(record: Record<string, unknown>): void {
    try {
      const line = Buffer.from(JSON.stringify({
        timestamp: new Date(this.now()).toISOString(),
        ...record,
      }) + '\n');
      if (line.byteLength > this.fileLimitBytes) return;
      if (this.currentBytes + line.byteLength > this.fileLimitBytes) this.rotate();
      if (this.fileDescriptor === null) this.openCurrent();

      let offset = 0;
      while (offset < line.byteLength) {
        offset += fs.writeSync(this.fileDescriptor!, line, offset, line.byteLength - offset);
      }
      this.currentBytes += line.byteLength;
      this.flushIfDue();
    } catch {
      // Diagnostics must never take down the application.
    }
  }

  flushIfDue(at = this.now()): void {
    if (at - this.lastSyncAt < 30_000) return;
    this.flush();
  }

  flush(): void {
    if (this.fileDescriptor === null) return;
    try {
      fs.fsyncSync(this.fileDescriptor);
      this.lastSyncAt = this.now();
    } catch {
      // A failed diagnostic fsync is not an application failure.
    }
  }

  close(): void {
    this.flush();
    if (this.fileDescriptor === null) return;
    try { fs.closeSync(this.fileDescriptor); } catch { /* best-effort shutdown */ }
    this.fileDescriptor = null;
  }

  private openCurrent(): void {
    fs.mkdirSync(path.dirname(this.currentPath), { recursive: true, mode: 0o700 });
    this.currentBytes = this.fileSize(this.currentPath);
    if (this.currentBytes > this.fileLimitBytes) {
      try { fs.truncateSync(this.currentPath, 0); } catch { return; }
      this.currentBytes = 0;
    }
    if (this.fileSize(this.previousPath) > this.fileLimitBytes) this.removeIfPresent(this.previousPath);
    this.fileDescriptor = fs.openSync(this.currentPath, 'a', 0o600);
  }

  private rotate(): void {
    this.flush();
    if (this.fileDescriptor !== null) {
      try { fs.closeSync(this.fileDescriptor); } catch { /* rotate still attempts to recover */ }
      this.fileDescriptor = null;
    }
    this.removeIfPresent(this.previousPath);
    try {
      fs.renameSync(this.currentPath, this.previousPath);
    } catch {
      try { fs.truncateSync(this.currentPath, 0); } catch { /* keep diagnostics best-effort */ }
    }
    this.currentBytes = 0;
    this.openCurrent();
  }

  private fileSize(filePath: string): number {
    try {
      const stats = fs.statSync(filePath);
      return stats.isFile() ? stats.size : 0;
    } catch {
      return 0;
    }
  }

  private removeIfPresent(filePath: string): void {
    try { fs.unlinkSync(filePath); } catch { /* already absent */ }
  }
}

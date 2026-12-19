// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type fs from 'fs';
import path from 'path';

export type DirectorySizePromises = Pick<typeof fs.promises, 'lstat' | 'readdir'>;

export interface DirectorySize {
  path: string;
  fileCount: number;
  bytes: number;
  allocatedBytes: number;
  truncated: boolean;
}

/**
 * Sizes a directory tree off the main-process event loop: every lstat/readdir is async,
 * at most `concurrency` are in flight (leaving libuv threads for app I/O), and the walk
 * stops at `entryLimit` entries and reports `truncated`.
 */
export class DirectorySizeSampler {
  constructor(
    private readonly filesystem: DirectorySizePromises,
    private readonly entryLimit = 5_000,
    private readonly concurrency = 2,
  ) {}

  async measure(directoryPath: string): Promise<DirectorySize> {
    const walk = new DirectoryWalk(this.filesystem, directoryPath, this.entryLimit);
    await Promise.all(Array.from({ length: Math.max(1, this.concurrency) }, () => walk.drain()));
    return walk.result();
  }
}

/** One walk's state; workers share its queue so the concurrency cap holds for the whole tree. */
class DirectoryWalk {
  private readonly pending: string[];
  private active = 0;
  private visited = 0;
  private fileCount = 0;
  private bytes = 0;
  private allocatedBytes = 0;
  private truncated = false;
  private readonly idleWaiters: Array<() => void> = [];

  constructor(
    private readonly filesystem: DirectorySizePromises,
    private readonly root: string,
    private readonly entryLimit: number,
  ) {
    this.pending = [root];
  }

  async drain(): Promise<void> {
    for (;;) {
      if (this.visited >= this.entryLimit) {
        if (this.pending.length) this.truncated = true;
        this.wakeAll();
        return;
      }
      const current = this.pending.pop();
      if (current === undefined) {
        if (this.active === 0) {
          this.wakeAll();
          return;
        }
        // Another worker may still discover children; wait for it instead of exiting early.
        await new Promise<void>(resolve => this.idleWaiters.push(resolve));
        continue;
      }
      this.visited++;
      this.active++;
      try {
        await this.visit(current);
      } finally {
        this.active--;
        this.wakeAll();
      }
    }
  }

  result(): DirectorySize {
    return { path: this.root, fileCount: this.fileCount, bytes: this.bytes, allocatedBytes: this.allocatedBytes, truncated: this.truncated };
  }

  private async visit(current: string): Promise<void> {
    try {
      const stats = await this.filesystem.lstat(current);
      if (stats.isSymbolicLink()) return;
      if (stats.isFile()) {
        this.fileCount++;
        this.bytes += stats.size;
        this.allocatedBytes += stats.blocks * 512;
        return;
      }
      if (!stats.isDirectory()) return;
      for (const entry of await this.filesystem.readdir(current, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        if (this.visited + this.pending.length >= this.entryLimit) {
          this.truncated = true;
          break;
        }
        this.pending.push(path.join(current, entry.name));
      }
    } catch {
      // Missing and concurrently rotated directories are valid startup states.
    }
  }

  private wakeAll(): void {
    for (const wake of this.idleWaiters.splice(0)) wake();
  }
}

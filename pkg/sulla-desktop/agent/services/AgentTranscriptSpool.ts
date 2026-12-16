// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/** What a lane needs to know about a spool file it finds when it opens. */
export interface SpoolFileState {
  size: number;
  /** False when a crash left a torn last line; the next append must start on a new line. */
  endsWithNewline: boolean;
}

/** File operations the transcript writer performs on its spool. */
export interface AgentTranscriptSpoolPort {
  inspect(threadId: string): Promise<SpoolFileState>;
  append(threadId: string, text: string): Promise<void>;
  read(threadId: string, start: number, end: number): Promise<Buffer>;
  remove(threadId: string): Promise<void>;
  listThreadIds(): Promise<string[]>;
  /** Flushes the thread's spool to stable storage (fsync). No-op when it does not exist. */
  sync(threadId: string): Promise<void>;
  /** Process-exit path only: synchronous (append + fsync) so it completes before the process ends. */
  appendSyncOnExit(threadId: string, text: string): void;
}

/**
 * The write-ahead spool: one append-only file per thread under
 * <logs>/transcript-spool/<hex thread id>.spool. A file exists only while it
 * holds rows Postgres has not confirmed; the writer deletes it as soon as
 * every row in it is saved. Every agent-path operation is async.
 *
 * The folder lives under the logs dir but never matches conv_*.jsonl or
 * <agent>_<id>.log, so no history reader or log sweep touches it.
 */
export class AgentTranscriptSpool implements AgentTranscriptSpoolPort {
  static readonly folderName = 'transcript-spool';
  private static readonly extension = '.spool';
  /** Longer hex names would pass common 255-byte file-name limits; those threads use a hashed name. */
  private static readonly maxHexNameLength = 200;
  private static readonly headBytes = 64 * 1024;

  private readonly directory: string;
  private directoryReady: Promise<void> | null = null;

  constructor(logsDir: string) {
    this.directory = path.join(logsDir, AgentTranscriptSpool.folderName);
  }

  async inspect(threadId: string): Promise<SpoolFileState> {
    const file = this.filePath(threadId);
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(file, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { size: 0, endsWithNewline: true };
      throw error;
    }
    try {
      const { size } = await handle.stat();
      if (size === 0) return { size, endsWithNewline: true };
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, size - 1);
      return { size, endsWithNewline: last[0] === 0x0a };
    } finally {
      await handle.close();
    }
  }

  async append(threadId: string, text: string): Promise<void> {
    await this.ensureDirectory();
    await fsp.appendFile(this.filePath(threadId), text, 'utf8');
  }

  async read(threadId: string, start: number, end: number): Promise<Buffer> {
    const length = Math.max(0, end - start);
    if (length === 0) return Buffer.alloc(0);
    const handle = await fsp.open(this.filePath(threadId), 'r');
    try {
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      return offset === length ? buffer : buffer.subarray(0, offset);
    } finally {
      await handle.close();
    }
  }

  async remove(threadId: string): Promise<void> {
    await fsp.unlink(this.filePath(threadId)).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }

  async listThreadIds(): Promise<string[]> {
    let names: string[];
    try {
      names = await fsp.readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const threadIds: string[] = [];
    for (const name of names.filter(entry => entry.endsWith(AgentTranscriptSpool.extension))) {
      const threadId = await this.threadIdFromName(name);
      if (threadId !== null) threadIds.push(threadId);
    }
    return threadIds;
  }

  async sync(threadId: string): Promise<void> {
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(this.filePath(threadId), 'r+');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  appendSyncOnExit(threadId: string, text: string): void {
    fs.mkdirSync(this.directory, { recursive: true });
    const descriptor = fs.openSync(this.filePath(threadId), 'a');
    try {
      fs.writeFileSync(descriptor, text, 'utf8');
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
  }

  private ensureDirectory(): Promise<void> {
    if (!this.directoryReady) {
      this.directoryReady = fsp.mkdir(this.directory, { recursive: true }).then(() => undefined);
      // A failed mkdir (disk full, permissions) must be retried on the next append.
      this.directoryReady.catch(() => { this.directoryReady = null });
    }
    return this.directoryReady;
  }

  /** Hex keeps a thread id a safe, reversible file name; very long ids get a hashed name. */
  private filePath(threadId: string): string {
    const hex = Buffer.from(threadId, 'utf8').toString('hex');
    const stem = hex.length <= AgentTranscriptSpool.maxHexNameLength
      ? hex
      : `h${ createHash('sha256').update(threadId, 'utf8').digest('hex') }`;
    return path.join(this.directory, `${ stem }${ AgentTranscriptSpool.extension }`);
  }

  private async threadIdFromName(name: string): Promise<string | null> {
    const stem = name.slice(0, -AgentTranscriptSpool.extension.length);
    if (/^(?:[0-9a-f]{2})+$/.test(stem)) return Buffer.from(stem, 'hex').toString('utf8');
    if (!/^h[0-9a-f]{64}$/.test(stem)) return null;
    // Hashed names: every record carries its threadId near the start of its line.
    try {
      const handle = await fsp.open(path.join(this.directory, name), 'r');
      try {
        const head = Buffer.alloc(AgentTranscriptSpool.headBytes);
        const { bytesRead } = await handle.read(head, 0, head.length, 0);
        const match = /"threadId":("(?:[^"\\]|\\.)*")/.exec(head.subarray(0, bytesRead).toString('utf8'));
        const threadId = match ? JSON.parse(match[1]) as unknown : null;
        return typeof threadId === 'string' && path.basename(this.filePath(threadId)) === name ? threadId : null;
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
  }
}

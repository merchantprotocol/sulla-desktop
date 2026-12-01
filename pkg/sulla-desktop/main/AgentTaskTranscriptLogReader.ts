// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs/promises';
import path from 'node:path';

import { LogSecretScrubber } from '@pkg/agent/services/LogSecretScrubber';

import { AgentTaskTranscriptLogEventMapper } from './AgentTaskTranscriptLogEventMapper';
import { AgentTaskTranscriptLogSource, type TranscriptFileHandle } from './AgentTaskTranscriptLogSource';
import type { AgentTaskTranscriptNotice } from './AgentTaskTranscriptTypes';

type TranscriptFileSystem = {
  open(file: string, flags: string): Promise<TranscriptFileHandle>;
  realpath(file: string): Promise<string>;
};

export interface AgentTaskTranscriptOpenedLog {
  source: AgentTaskTranscriptLogSource | null;
  missing: boolean;
  notices: AgentTaskTranscriptNotice[];
  close(): Promise<AgentTaskTranscriptNotice[]>;
}

/** Opens conversation JSONL logs inside the logs directory for bounded, newest-first paging. */
export class AgentTaskTranscriptLogReader {
  private static readonly BLOCK_BYTES = 64 * 1024;
  private static readonly MAX_ENTRY_BYTES = 256 * 1024;
  private readonly files: TranscriptFileSystem;
  private readonly mapper: AgentTaskTranscriptLogEventMapper;

  constructor(private readonly logsDir: () => string, files?: TranscriptFileSystem, secrets = new LogSecretScrubber()) {
    this.files = files ?? (fs as unknown as TranscriptFileSystem);
    this.mapper = new AgentTaskTranscriptLogEventMapper(secrets);
  }

  /** Open the log for one page, scanning backwards from `beforeOffset` (or the tail when null). */
  async open(file: string, threadId: string, taskLive: boolean, beforeOffset: number | null): Promise<AgentTaskTranscriptOpenedLog> {
    const safePath = await this.safeLogPath(file);
    if (!safePath) return this.opened(null, true, []);
    let handle: TranscriptFileHandle | undefined;
    try {
      handle = await this.files.open(safePath, 'r');
      const source = await AgentTaskTranscriptLogSource.open(handle, this.mapper, threadId, taskLive, beforeOffset);
      return this.opened(source, false, [], handle);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      if (this.errorCode(error) === 'ENOENT') return this.opened(null, true, []);
      return this.opened(null, false, [this.unreadableNotice()]);
    }
  }

  /** Read full tool-call data from the conversation JSONL record, redacted structurally and as text. */
  async payload(file: string, entryId: string): Promise<{ args: string; result: string }> {
    if (typeof entryId !== 'string' || entryId.length > 64) return this.emptyPayload();
    const match = /^log:(\d{1,20})$/.exec(entryId);
    if (!match) return this.emptyPayload();
    const offset = Number(match[1]);
    if (!Number.isSafeInteger(offset) || offset < 0) return this.emptyPayload();
    const safePath = await this.safeLogPath(file);
    if (!safePath) return this.emptyPayload();

    let handle: TranscriptFileHandle | undefined;
    try {
      handle = await this.files.open(safePath, 'r');
      const stat = await handle.stat();
      const event = await this.readJsonlEventAt(handle, offset, stat.size);
      if (!event || event.type !== 'tool_call') return this.emptyPayload();
      return this.mapper.payload(event);
    } catch {
      return this.emptyPayload();
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  private opened(source: AgentTaskTranscriptLogSource | null, missing: boolean, notices: AgentTaskTranscriptNotice[], handle?: TranscriptFileHandle): AgentTaskTranscriptOpenedLog {
    return {
      source,
      missing,
      notices,
      close: async() => {
        const closing: AgentTaskTranscriptNotice[] = [];
        if (source && await source.partial()) {
          closing.push(source.unreadable
            ? this.unreadableNotice()
            : { kind: 'partial-log', text: 'The conversation log is incomplete or changed while it was read; complete entries and saved task history are shown.' });
        }
        await handle?.close().catch(() => undefined);
        return closing;
      },
    };
  }

  private unreadableNotice(): AgentTaskTranscriptNotice {
    return { kind: 'partial-log', text: 'The conversation log could not be read completely; showing the saved task history that is available.' };
  }

  private async safeLogPath(file: string): Promise<string | null> {
    try {
      const root = path.resolve(this.logsDir());
      const candidate = path.resolve(file);
      if (!this.isWithin(candidate, root)) return null;
      const [realRoot, realCandidate] = await Promise.all([this.files.realpath(root), this.files.realpath(candidate)]);
      return this.isWithin(realCandidate, realRoot) ? realCandidate : null;
    } catch {
      return null;
    }
  }

  private isWithin(file: string, root: string): boolean { return file === root || file.startsWith(root + path.sep) }

  private async readJsonlEventAt(handle: TranscriptFileHandle, offset: number, size: number): Promise<any | null> {
    if (offset >= size) return null;
    const pieces: Buffer[] = [];
    let position = offset;
    while (position < size) {
      const remaining = AgentTaskTranscriptLogReader.MAX_ENTRY_BYTES - (position - offset);
      if (remaining <= 0) return null;
      const buffer = Buffer.alloc(Math.min(AgentTaskTranscriptLogReader.BLOCK_BYTES, remaining, size - position));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) return null;
      const bytes = buffer.subarray(0, bytesRead);
      const newline = bytes.indexOf(0x0a);
      if (newline >= 0) {
        pieces.push(bytes.subarray(0, newline));
        try { return JSON.parse(Buffer.concat(pieces).toString('utf8')) } catch { return null }
      }
      pieces.push(bytes);
      position += bytesRead;
    }
    return null;
  }

  private emptyPayload(): { args: string; result: string } { return { args: '', result: '' } }

  private errorCode(error: unknown): string | undefined {
    return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  }
}

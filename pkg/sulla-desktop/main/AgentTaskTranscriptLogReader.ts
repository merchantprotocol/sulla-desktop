// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs/promises';
import path from 'node:path';

import type { AgentTaskTranscriptEntry, AgentTaskTranscriptNotice } from './AgentTaskTranscriptTypes';
import { AgentTaskTranscriptPageWindow } from './AgentTaskTranscriptPageWindow';
import { LogSecretScrubber } from './LogSecretScrubber';

type TranscriptFileSystem = Pick<typeof fs, 'open' | 'realpath'>;
type TranscriptFileHandle = Awaited<ReturnType<typeof fs.open>>;
type DecodedLogLine = { entry: AgentTaskTranscriptEntry; offset: number };

/** Reads only redacted JSONL conversation files; tail paging never uses a fixed total-log cap. */
export class AgentTaskTranscriptLogReader {
  private static readonly PREVIEW_BYTES = 4 * 1024;
  private static readonly BLOCK_BYTES = 64 * 1024;
  private readonly files: TranscriptFileSystem;

  constructor(private readonly logsDir: () => string, files: TranscriptFileSystem = fs, private readonly secrets = new LogSecretScrubber()) {
    this.files = files;
  }

  async read(file: string, threadId: string, window: AgentTaskTranscriptPageWindow, taskLive = false): Promise<{ missing: boolean; notices: AgentTaskTranscriptNotice[] }> {
    const notices: AgentTaskTranscriptNotice[] = [];
    const safePath = await this.safeLogPath(file);
    if (!safePath) return { missing: true, notices };
    let handle: TranscriptFileHandle | undefined;
    try {
      handle = await this.files.open(safePath, 'r');
      const initialStat = await handle.stat();
      let position = initialStat.size;
      let carry = Buffer.alloc(0);
      let skipTail = false;
      let firstUserId: string | undefined;
      let firstUserOffset = Infinity;
      let partial = false;
      if (position > 0) {
        const lastByte = Buffer.alloc(1);
        const { bytesRead } = await handle.read(lastByte, 0, 1, position - 1);
        if (bytesRead !== 1) partial = true;
        else {
          skipTail = lastByte[0] !== 0x0a;
          partial = skipTail;
        }
      }

      while (position > 0) {
        const start = Math.max(0, position - AgentTaskTranscriptLogReader.BLOCK_BYTES);
        const requested = position - start;
        const block = Buffer.alloc(requested);
        const { bytesRead } = await handle.read(block, 0, requested, start);
        if (bytesRead !== requested) partial = true;
        if (bytesRead === 0) break;
        const combined = Buffer.concat([block.subarray(0, bytesRead), carry]);
        let segmentEnd = combined.length;
        for (let index = bytesRead - 1; index >= 0; index--) {
          if (combined[index] !== 0x0a) continue;
          if (skipTail) {
            skipTail = false;
            segmentEnd = index;
            continue;
          }
          const line = combined.subarray(index + 1, segmentEnd);
          const lineOffset = start + index + 1;
          if (line.length) {
            const decoded = this.decodeLine(line, lineOffset, threadId, taskLive);
            if (decoded === 'malformed') partial = true;
            else if (decoded) {
              if (decoded.entry.kind === 'user' && decoded.offset < firstUserOffset) {
                firstUserOffset = decoded.offset;
                firstUserId = decoded.entry.id;
              }
              window.add(decoded.entry);
            }
          }
          segmentEnd = index;
        }
        carry = combined.subarray(0, segmentEnd);
        position = start;
      }

      if (!skipTail && carry.length) {
        const decoded = this.decodeLine(carry, 0, threadId, taskLive);
        if (decoded === 'malformed') partial = true;
        else if (decoded) {
          if (decoded.entry.kind === 'user') firstUserId = decoded.entry.id;
          window.add(decoded.entry);
        }
      } else if (skipTail) {
        partial = true;
      }

      const finalStat = await handle.stat().catch(() => null);
      if (!finalStat || finalStat.size !== initialStat.size) partial = true;
      window.markBrief(firstUserId);
      if (partial) this.addNotice(notices, { kind: 'partial-log', text: 'The conversation log is incomplete or changed while it was read; complete entries and saved task history are shown.' });
      return { missing: false, notices };
    } catch (error) {
      if (this.errorCode(error) === 'ENOENT') return { missing: true, notices };
      this.addNotice(notices, { kind: 'partial-log', text: 'The conversation log could not be read completely; showing the saved task history that is available.' });
      return { missing: false, notices };
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  /** Read full tool-call data only from the redacted conversation JSONL record. */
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
      return { args: this.secrets.scrub(this.stringifyValue(event.args)), result: this.secrets.scrub(this.stringifyValue(event.result)) };
    } catch {
      return this.emptyPayload();
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  private decodeLine(line: Buffer, offset: number, threadId: string, taskLive: boolean): DecodedLogLine | null | 'malformed' {
    let event: any;
    try {
      event = JSON.parse(line.toString('utf8'));
    } catch {
      return 'malformed';
    }
    if (!event || typeof event !== 'object') return null;
    const ts = String(event.ts ?? event.timestamp ?? '');
    const id = `log:${ String(offset).padStart(20, '0') }`;
    const entry = this.mapEvent(event, id, ts, offset, threadId, taskLive);
    return entry ? { entry, offset } : null;
  }

  private mapEvent(event: any, id: string, ts: string, offset: number, threadId: string, taskLive: boolean): AgentTaskTranscriptEntry | null {
    if (event.type === 'message') {
      const role = String(event.role ?? '').toLowerCase();
      const subtype = String(event.kind ?? event.subtype ?? event.messageType ?? '').toLowerCase();
      if (role === 'user') return { id, ts, kind: 'user', text: this.secrets.scrub(this.contentText(event.content ?? event.text ?? event.message)) };
      if (role === 'assistant') return { id, ts, kind: subtype === 'thinking' || subtype === 'reasoning' ? 'thinking' : 'assistant', text: this.secrets.scrub(this.contentText(event.content ?? event.text ?? event.message ?? event.thinking)) };
    }
    if (event.type === 'thinking' || event.type === 'reasoning') {
      return { id, ts, kind: 'thinking', text: this.secrets.scrub(this.contentText(event.text ?? event.thinking ?? event.content ?? event.message)) };
    }
    const codexKind = event.item?.item_type ?? event.item?.type;
    const codexItem = event.type === 'item.completed' && (codexKind === 'agent_message' || codexKind === 'reasoning') ? event.item : null;
    const legacyMessage = event.msg?.type === 'agent_message' ? event.msg : null;
    const codexText = event.type === 'agent_message'
      ? event.content ?? event.text ?? event.message
      : codexItem && codexKind === 'reasoning' ? this.contentText(codexItem.summary)
        : codexItem?.text ?? legacyMessage?.message;
    if (typeof codexText === 'string' && codexText) return { id, ts, kind: codexKind === 'reasoning' ? 'thinking' : 'assistant', text: this.secrets.scrub(codexText) };
    if (event.type === 'tool_call') {
      const argsPreview = this.preview(event.args);
      const resultPreview = this.preview(event.result);
      const result = event.result;
      const resultHasError = result !== null && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'error');
      const status = resultHasError ? 'error' : result === undefined && taskLive ? 'running' : 'ok';
      const timestamp = Date.parse(ts);
      const startedAt = typeof event.startedAt === 'string'
        ? Date.parse(event.startedAt)
        : typeof event.startedAt === 'number' ? event.startedAt : Number.NaN;
      const durationMs = typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
        ? event.durationMs
        : Number.isFinite(timestamp) && Number.isFinite(startedAt) && timestamp >= startedAt ? timestamp - startedAt : null;
      return {
        id,
        ts,
        kind: 'tool',
        tool: {
          callId: this.secrets.scrub(String(event.toolCallId ?? event.callId ?? `${ threadId }:${ offset }`)),
          name: this.secrets.scrub(String(event.toolName ?? event.name ?? 'tool')),
          argsPreview: argsPreview.text,
          resultPreview: resultPreview.text,
          status,
          durationMs,
          hasMore: argsPreview.hasMore || resultPreview.hasMore,
        },
      };
    }
    return null;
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
      const buffer = Buffer.alloc(Math.min(AgentTaskTranscriptLogReader.BLOCK_BYTES, size - position));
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

  private contentText(value: unknown): string {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(item => this.contentText(item?.text ?? item?.content ?? item)).filter(Boolean).join('\n');
    return this.stringifyValue(value);
  }

  private stringifyValue(value: unknown): string {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value, null, 2) ?? '' } catch { return String(value) }
  }

  private preview(value: unknown): { text: string; hasMore: boolean } {
    const full = this.secrets.scrub(this.stringifyValue(value));
    if (Buffer.byteLength(full, 'utf8') <= AgentTaskTranscriptLogReader.PREVIEW_BYTES) return { text: full, hasMore: false };
    let text = '';
    let bytes = 0;
    for (const character of full) {
      const size = Buffer.byteLength(character, 'utf8');
      if (bytes + size > AgentTaskTranscriptLogReader.PREVIEW_BYTES) break;
      text += character;
      bytes += size;
    }
    return { text, hasMore: true };
  }

  private emptyPayload(): { args: string; result: string } { return { args: '', result: '' } }

  private errorCode(error: unknown): string | undefined {
    return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  }

  private addNotice(notices: AgentTaskTranscriptNotice[], notice: AgentTaskTranscriptNotice): void {
    if (!notices.some(existing => existing.kind === notice.kind && existing.text === notice.text)) notices.push(notice);
  }
}

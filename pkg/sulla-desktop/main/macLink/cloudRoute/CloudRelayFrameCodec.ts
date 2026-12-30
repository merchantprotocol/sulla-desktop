// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'crypto';

// Allows the frozen 512 KiB envelope body plus its small wire metadata.
const MAX_FRAME_BYTES = 520 * 1024;
const PART_BYTES = 180 * 1024;
const MAX_PARTS = Math.ceil(MAX_FRAME_BYTES / PART_BYTES);
const MAX_ASSEMBLIES = 8;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const ASSEMBLY_TIMEOUT_MS = 30_000;
const COMPLETED_ID_TTL_MS = 60_000;
const MAX_COMPLETED_IDS = 128;
const CHUNK_MARKER = 'sulla-mac-link-chunk-v1';

type LinkFrameChunk = {
  __macLinkChunk: typeof CHUNK_MARKER;
  id: string;
  index: number;
  total: number;
  data: string;
};

type CodecResult = { status: 'pending' | 'rejected' } | { status: 'complete'; frame: unknown };

interface PendingAssembly {
  total: number;
  parts: Map<number, Buffer>;
  bytes: number;
  timer: ReturnType<typeof setTimeout>;
}

interface CompletedId {
  timer: ReturnType<typeof setTimeout>;
}

/** Encodes large link frames into bounded Cloud client frames and rejoins them safely. */
export class CloudRelayFrameCodec {
  private readonly assemblies = new Map<string, PendingAssembly>();
  private readonly completed = new Map<string, CompletedId>();
  private bufferedBytes = 0;

  constructor(private readonly setTimer: typeof setTimeout = setTimeout, private readonly clearTimer: typeof clearTimeout = clearTimeout) {}

  /** Small frames pass through unchanged; larger frames are split at 180 KiB before base64 expansion. */
  split(frame: unknown): unknown[] {
    let encoded: string | undefined;
    try { encoded = JSON.stringify(frame) } catch { throw new TypeError('MacLink frame is not JSON serializable') }
    if (encoded === undefined) throw new TypeError('MacLink frame is not JSON serializable');
    const bytes = Buffer.from(encoded, 'utf8');
    if (bytes.length > MAX_FRAME_BYTES) throw new RangeError('MacLink frame exceeds 512 KiB');
    if (bytes.length <= PART_BYTES) return [frame];

    const total = Math.ceil(bytes.length / PART_BYTES);
    const id = crypto.randomUUID();
    const parts: LinkFrameChunk[] = [];
    for (let index = 0; index < total; index++) {
      const start = index * PART_BYTES;
      const data = bytes.subarray(start, Math.min(bytes.length, start + PART_BYTES)).toString('base64');
      parts.push({ __macLinkChunk: CHUNK_MARKER, id, index, total, data });
    }
    return parts;
  }

  /** Returns the original frame only after every numbered part has arrived and validated. */
  accept(value: unknown): CodecResult {
    if (!this.isChunk(value)) {
      let encoded: string | undefined;
      try { encoded = JSON.stringify(value) } catch { return { status: 'rejected' } }
      if (encoded === undefined || Buffer.byteLength(encoded, 'utf8') > PART_BYTES) return { status: 'rejected' };
      return { status: 'complete', frame: value };
    }

    const chunk = value;
    if (!/^[0-9a-f-]{36}$/i.test(chunk.id) || !Number.isInteger(chunk.total) || chunk.total < 2 || chunk.total > MAX_PARTS
        || !Number.isInteger(chunk.index) || chunk.index < 0 || chunk.index >= chunk.total
        || typeof chunk.data !== 'string' || !chunk.data || chunk.data.length > Math.ceil(PART_BYTES / 3) * 4) {
      this.drop(chunk.id);
      return { status: 'rejected' };
    }
    if (this.completed.has(chunk.id)) return { status: 'rejected' };

    const bytes = Buffer.from(chunk.data, 'base64');
    if (bytes.length === 0 || bytes.length > PART_BYTES || bytes.toString('base64') !== chunk.data) {
      this.drop(chunk.id);
      return { status: 'rejected' };
    }

    let assembly = this.assemblies.get(chunk.id);
    if (!assembly) {
      if (this.assemblies.size >= MAX_ASSEMBLIES || this.bufferedBytes + bytes.length > MAX_BUFFERED_BYTES) return { status: 'rejected' };
      const timer = this.setTimer(() => this.drop(chunk.id), ASSEMBLY_TIMEOUT_MS);
      assembly = { total: chunk.total, parts: new Map(), bytes: 0, timer };
      this.assemblies.set(chunk.id, assembly);
    } else if (assembly.total !== chunk.total) {
      this.drop(chunk.id);
      return { status: 'rejected' };
    }

    const previous = assembly.parts.get(chunk.index);
    if (previous) {
      if (!previous.equals(bytes)) {
        this.drop(chunk.id);
        return { status: 'rejected' };
      }
      return { status: 'pending' };
    }
    if (this.bufferedBytes + bytes.length > MAX_BUFFERED_BYTES || assembly.bytes + bytes.length > MAX_FRAME_BYTES) {
      this.drop(chunk.id);
      return { status: 'rejected' };
    }
    assembly.parts.set(chunk.index, bytes);
    assembly.bytes += bytes.length;
    this.bufferedBytes += bytes.length;
    if (assembly.parts.size !== assembly.total) return { status: 'pending' };

    const ordered: Buffer[] = [];
    for (let index = 0; index < assembly.total; index++) {
      const part = assembly.parts.get(index);
      if (!part) return { status: 'pending' };
      ordered.push(part);
    }
    const encoded = Buffer.concat(ordered, assembly.bytes).toString('utf8');
    let frame: unknown;
    try { frame = JSON.parse(encoded) } catch {
      this.drop(chunk.id);
      return { status: 'rejected' };
    }
    this.drop(chunk.id);
    this.rememberCompleted(chunk.id);
    return { status: 'complete', frame };
  }

  clear(): void {
    for (const id of [...this.assemblies.keys()]) this.drop(id);
    for (const [id, completed] of this.completed) {
      this.clearTimer(completed.timer);
      this.completed.delete(id);
    }
  }

  private isChunk(value: unknown): value is LinkFrameChunk {
    return !!value && typeof value === 'object' && (value as LinkFrameChunk).__macLinkChunk === CHUNK_MARKER;
  }

  private drop(id: string): void {
    const assembly = this.assemblies.get(id);
    if (assembly) {
      this.clearTimer(assembly.timer);
      this.bufferedBytes -= assembly.bytes;
      this.assemblies.delete(id);
    }
  }

  private rememberCompleted(id: string): void {
    if (this.completed.size >= MAX_COMPLETED_IDS) {
      const oldest = this.completed.keys().next().value;
      if (oldest) this.forgetCompleted(oldest);
    }
    const timer = this.setTimer(() => this.forgetCompleted(id), COMPLETED_ID_TTL_MS);
    this.completed.set(id, { timer });
  }

  private forgetCompleted(id: string): void {
    const completed = this.completed.get(id);
    if (!completed) return;
    this.clearTimer(completed.timer);
    this.completed.delete(id);
  }
}

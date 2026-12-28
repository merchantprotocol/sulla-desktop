// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Buffer } from 'node:buffer';

/** One field shortened to fit a tool-result byte budget; `path` is an RFC 6901 JSON Pointer. */
export interface TruncatedField {
  path: string;
  bytes: number;
}

/** A byte window of one field's full value, for reading a truncated field in pieces. */
export interface FieldSlice {
  fieldPath: string;
  /** `text` when the field is a string; `json` when it is any other value, serialized compactly. */
  encoding: 'text' | 'json';
  totalBytes: number;
  fieldOffset: number;
  text: string;
  nextFieldOffset: number | null;
  done: boolean;
}

export interface FittedJson<T> {
  value: T;
  truncated: TruncatedField[];
  /** Field cap (bytes) used for the fitted value; reuse it for sibling items of the same page. */
  fieldBytes: number;
}

/** Builds the hint appended to a truncation marker telling the caller how to fetch the full field. */
export type TruncationHint = (path: string) => string;

/**
 * Keeps agent tool results under the relay's per-result cap (RELAY_TOOL_RESULT_MAX_BYTES, 1 MiB).
 *
 * Sizes are measured as the result is carried on the wire: the compact JSON text embedded as a JSON
 * string inside the relay envelope, so escaping overhead is counted. Oversized strings are cut with
 * a marker naming the full size and how to fetch it; containers that still do not fit are replaced
 * by a marker. The root value keeps its shape so callers can still read its scalar fields.
 */
export class BoundedJsonOutput {
  static readonly DEFAULT_MAX_BYTES = 256 * 1024;
  static readonly HARD_MAX_BYTES = 768 * 1024;
  static readonly MIN_MAX_BYTES = 16 * 1024;
  private static readonly MIN_FIELD_BYTES = 256;
  /** Room kept for slice/page metadata around a payload. */
  private static readonly ENVELOPE_RESERVE_BYTES = 2 * 1024;

  constructor(
    private readonly defaultMaxBytes = BoundedJsonOutput.DEFAULT_MAX_BYTES,
    private readonly hardMaxBytes = BoundedJsonOutput.HARD_MAX_BYTES,
  ) {}

  /** Resolves a caller's `maxBytes` request to a budget within [MIN_MAX_BYTES, hard max]. */
  budget(requested: unknown): number {
    if (requested === undefined || requested === null || requested === '') return this.defaultMaxBytes;
    const value = Math.trunc(Number(requested));
    if (!Number.isFinite(value) || value <= 0) throw new Error('maxBytes must be a positive integer.');
    return Math.min(this.hardMaxBytes, Math.max(BoundedJsonOutput.MIN_MAX_BYTES, value));
  }

  serialize(value: unknown): string {
    return JSON.stringify(value) ?? 'null';
  }

  /** Wire size of a value as a tool result: its compact JSON, escaped again inside the relay envelope. */
  bytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(this.serialize(value)), 'utf8');
  }

  /**
   * Shrinks `value` until it fits `budget` bytes, halving the per-field cap from `initialFieldBytes`.
   * Always returns a value that fits: below the minimum field cap, oversized containers are collapsed.
   */
  fit<T>(value: T, budget: number, hint: TruncationHint, initialFieldBytes = budget): FittedJson<T> {
    if (this.bytes(value) <= budget) return { value, truncated: [], fieldBytes: initialFieldBytes };
    let fieldBytes = Math.max(BoundedJsonOutput.MIN_FIELD_BYTES, Math.min(initialFieldBytes, budget));
    for (;;) {
      const truncated: TruncatedField[] = [];
      const shortened = this.shortenStrings(value, '', fieldBytes, hint, truncated) as T;
      if (this.bytes(shortened) <= budget) return { value: shortened, truncated, fieldBytes };
      if (fieldBytes <= BoundedJsonOutput.MIN_FIELD_BYTES) {
        const collapsed = this.collapseContainers(shortened, '', Math.max(BoundedJsonOutput.MIN_FIELD_BYTES, Math.floor(budget / 8)), hint, truncated) as T;
        return { value: collapsed, truncated, fieldBytes };
      }
      fieldBytes = Math.max(BoundedJsonOutput.MIN_FIELD_BYTES, Math.floor(fieldBytes / 2));
    }
  }

  /**
   * Packs leading `items` into `budget` bytes for one page. Every item is first capped at `fieldBytes`
   * per string when given. The first item always fits (shrunk if needed) so paging always advances;
   * a later item that does not fit ends the page. `count` is how many items were consumed.
   * Truncation paths are prefixed with `pathOf(index)`; `hint` receives the item-relative path.
   */
  pack<T>(
    items: readonly T[],
    budget: number,
    hint: (index: number, path: string) => string,
    pathOf: (index: number) => string,
    fieldBytes?: number,
  ): { items: T[]; truncated: TruncatedField[]; count: number } {
    const packed: T[] = [];
    const truncated: TruncatedField[] = [];
    let used = 2;
    for (let index = 0; index < items.length; index++) {
      const itemHint: TruncationHint = path => hint(index, path);
      let itemTruncated: TruncatedField[] = [];
      let item = items[index];
      if (fieldBytes !== undefined) item = this.shortenStrings(item, '', fieldBytes, itemHint, itemTruncated) as T;
      const size = this.bytes(item) + 1;
      if (used + size > budget) {
        if (packed.length > 0) break;
        const fitted = this.fit(items[index], Math.max(BoundedJsonOutput.MIN_FIELD_BYTES, budget - used), itemHint, fieldBytes);
        item = fitted.value;
        itemTruncated = fitted.truncated;
      }
      packed.push(item);
      used += this.bytes(item) + 1;
      truncated.push(...itemTruncated.map(entry => ({ ...entry, path: `${ pathOf(index) }${ entry.path }` })));
    }
    return { items: packed, truncated, count: packed.length };
  }

  /** Reads `fieldPath` of `root` starting at byte `fieldOffset`, returning as many bytes as fit `budget`. */
  slice(root: unknown, fieldPath: string, fieldOffset: unknown, budget: number): FieldSlice {
    const target = this.resolve(root, fieldPath);
    if (target === undefined) throw new Error(`No field at fieldPath "${ fieldPath }".`);
    const encoding = typeof target === 'string' ? 'text' : 'json';
    const full = Buffer.from(typeof target === 'string' ? target : this.serialize(target), 'utf8');
    const start = this.boundaryAtOrAfter(full, this.parseOffset(fieldOffset));
    let take = Math.max(1, budget - BoundedJsonOutput.ENVELOPE_RESERVE_BYTES);
    let end = this.boundaryAtOrBefore(full, Math.min(full.length, start + take), start);
    // Escaping can inflate text (quotes, newlines, control characters): shrink until the slice fits.
    while (end > start && this.bytes(full.subarray(start, end).toString('utf8')) > budget - BoundedJsonOutput.ENVELOPE_RESERVE_BYTES) {
      take = Math.max(1, Math.floor(take / 2));
      end = this.boundaryAtOrBefore(full, start + take, start);
    }
    // Always make progress: a window narrower than one character still returns that character.
    if (end === start && start < full.length) end = this.boundaryAtOrAfter(full, start + 1);
    const done = end >= full.length;
    return {
      fieldPath,
      encoding,
      totalBytes: full.length,
      fieldOffset: start,
      text: full.subarray(start, end).toString('utf8'),
      nextFieldOffset: done ? null : end,
      done,
    };
  }

  /** Resolves an RFC 6901 JSON Pointer (`""` is the root, `/tasks/0/result`). */
  resolve(root: unknown, pointer: string): unknown {
    if (typeof pointer !== 'string') throw new Error('fieldPath must be a JSON Pointer string such as "/tasks/0/result".');
    if (pointer === '') return root;
    if (!pointer.startsWith('/')) throw new Error('fieldPath must be a JSON Pointer starting with "/", e.g. "/tasks/0/result".');
    let current: unknown = root;
    for (const segment of pointer.slice(1).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'))) {
      if (current === null || typeof current !== 'object') return undefined;
      if (Array.isArray(current)) {
        if (!/^\d+$/.test(segment)) return undefined;
        current = current[Number(segment)];
      } else {
        if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
        current = (current as Record<string, unknown>)[segment];
      }
    }
    return current;
  }

  /** Bounded list of truncations for a response, so the list itself cannot blow the budget. */
  summarize(truncated: TruncatedField[], limit = 50): { truncatedFields?: TruncatedField[]; truncatedFieldCount?: number } {
    if (truncated.length === 0) return {};
    return {
      truncatedFields: truncated.slice(0, limit),
      ...(truncated.length > limit ? { truncatedFieldCount: truncated.length } : {}),
    };
  }

  private shortenStrings(value: unknown, path: string, fieldBytes: number, hint: TruncationHint, truncated: TruncatedField[]): unknown {
    if (typeof value === 'string') {
      const size = Buffer.byteLength(value, 'utf8');
      if (size <= fieldBytes) return value;
      truncated.push({ path, bytes: size });
      const kept = this.prefix(value, Math.max(0, fieldBytes - 160));
      return `${ kept }…[truncated: kept ${ Buffer.byteLength(kept, 'utf8') } of ${ size } bytes; ${ hint(path) }]`;
    }
    if (Array.isArray(value)) return value.map((item, index) => this.shortenStrings(item, `${ path }/${ index }`, fieldBytes, hint, truncated));
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) out[key] = this.shortenStrings(item, `${ path }/${ this.escape(key) }`, fieldBytes, hint, truncated);
      return out;
    }
    return value;
  }

  private collapseContainers(value: unknown, path: string, containerBytes: number, hint: TruncationHint, truncated: TruncatedField[]): unknown {
    if (!value || typeof value !== 'object') return value;
    const children = Array.isArray(value)
      ? value.map((item, index) => this.collapseContainers(item, `${ path }/${ index }`, containerBytes, hint, truncated))
      : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.collapseContainers(item, `${ path }/${ this.escape(key) }`, containerBytes, hint, truncated)]));
    if (path === '') return children;
    const size = Buffer.byteLength(this.serialize(children), 'utf8');
    if (size <= containerBytes) return children;
    truncated.push({ path, bytes: Buffer.byteLength(this.serialize(value), 'utf8') });
    return `[omitted ${ Array.isArray(value) ? `array of ${ value.length } items` : 'object' }; ${ hint(path) }]`;
  }

  /** Longest prefix of `text` within `maxBytes` UTF-8 bytes, never splitting a character. */
  private prefix(text: string, maxBytes: number): string {
    const buffer = Buffer.from(text, 'utf8');
    return buffer.subarray(0, this.boundaryAtOrBefore(buffer, Math.min(buffer.length, maxBytes), 0)).toString('utf8');
  }

  private boundaryAtOrBefore(buffer: Buffer, index: number, floor: number): number {
    let position = Math.min(index, buffer.length);
    while (position > floor && position < buffer.length && (buffer[position] & 0xC0) === 0x80) position--;
    return position;
  }

  private boundaryAtOrAfter(buffer: Buffer, index: number): number {
    let position = Math.min(index, buffer.length);
    while (position < buffer.length && (buffer[position] & 0xC0) === 0x80) position++;
    return position;
  }

  private parseOffset(value: unknown): number {
    if (value === undefined || value === null || value === '') return 0;
    const offset = Number(value);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('fieldOffset must be a non-negative integer byte offset.');
    return offset;
  }

  private escape(key: string): string {
    return key.replace(/~/g, '~0').replace(/\//g, '~1');
  }
}

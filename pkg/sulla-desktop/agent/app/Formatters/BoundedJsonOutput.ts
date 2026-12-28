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
  /** Root keys that carry pagination/budget control; the final bounding pass keeps them as long as possible. */
  private static readonly CONTROL_KEYS: ReadonlySet<string> = new Set(['truncated', 'maxBytes', 'nextCursor', 'nextAfterId', 'total', 'hasMore', 'count']);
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
   * Always returns a value that fits: below the minimum field cap, oversized containers are collapsed,
   * then the root's largest remaining children are bounded until the serialized size is within `budget`.
   */
  fit<T>(value: T, budget: number, hint: TruncationHint, initialFieldBytes = budget): FittedJson<T> {
    if (this.bytes(value) <= budget) return { value, truncated: [], fieldBytes: initialFieldBytes };
    let fieldBytes = Math.max(BoundedJsonOutput.MIN_FIELD_BYTES, Math.min(initialFieldBytes, budget));
    for (;;) {
      const truncated: TruncatedField[] = [];
      const shortened = this.shortenStrings(value, '', fieldBytes, hint, truncated) as T;
      if (this.bytes(shortened) <= budget) return { value: shortened, truncated, fieldBytes };
      if (fieldBytes <= BoundedJsonOutput.MIN_FIELD_BYTES) {
        const collapsed = this.collapseContainers(shortened, value, '', Math.max(BoundedJsonOutput.MIN_FIELD_BYTES, Math.floor(budget / 8)), hint, truncated);
        return { value: this.boundRoot(collapsed, value, budget, hint, truncated) as T, truncated, fieldBytes };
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

  /** Bounded list of truncations for a response, optionally capped to fit `maxBytes` on the wire. */
  summarize(truncated: TruncatedField[], limit = 50, maxBytes?: number): { truncatedFields?: TruncatedField[]; truncatedFieldCount?: number } {
    if (truncated.length === 0) return {};
    if (maxBytes !== undefined) return this.fitSummary({}, truncated, maxBytes, limit);
    const maxItems = Math.min(truncated.length, Math.max(0, Math.floor(limit)));
    return {
      ...(maxItems > 0 ? { truncatedFields: truncated.slice(0, maxItems) } : {}),
      ...(truncated.length > maxItems ? { truncatedFieldCount: truncated.length } : {}),
    };
  }

  /**
   * Appends truncation summary metadata onto `envelope` while guaranteeing the complete
   * wire-serialized response stays within `maxBytes`. Trims `truncatedFields` first and
   * preserves `truncatedFieldCount` whenever room allows.
   */
  attachSummary<T extends object>(
    envelope: T,
    truncated: TruncatedField[],
    maxBytes: number,
    limit = 50,
  ): T & { truncatedFields?: TruncatedField[]; truncatedFieldCount?: number } {
    return this.fitSummary(envelope, truncated, maxBytes, limit);
  }

  private fitSummary<T extends object>(
    envelope: T,
    truncated: TruncatedField[],
    maxBytes: number,
    limit: number,
  ): T & { truncatedFields?: TruncatedField[]; truncatedFieldCount?: number } {
    if (truncated.length === 0) return envelope;
    const maxItems = Math.min(truncated.length, Math.max(0, Math.floor(limit)));
    const build = (count: number): T & { truncatedFields?: TruncatedField[]; truncatedFieldCount?: number } => ({
      ...envelope,
      ...(count > 0 ? { truncatedFields: truncated.slice(0, count) } : {}),
      ...(count < truncated.length ? { truncatedFieldCount: truncated.length } : {}),
    });
    const full = build(maxItems);
    if (this.bytes(full) <= maxBytes) return full;
    if (maxItems === 0) return envelope;
    const count = this.largestFitting(maxItems - 1, candidate => build(candidate), maxBytes);
    return count === null ? envelope : build(count);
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

  private collapseContainers(
    value: unknown,
    original: unknown,
    path: string,
    containerBytes: number,
    hint: TruncationHint,
    truncated: TruncatedField[],
  ): unknown {
    if (!value || typeof value !== 'object') return value;
    const originalArray = Array.isArray(original) ? original : undefined;
    const originalRecord = original && typeof original === 'object' && !Array.isArray(original)
      ? original as Record<string, unknown>
      : undefined;
    const children = Array.isArray(value)
      ? value.map((item, index) => this.collapseContainers(item, originalArray ? originalArray[index] : item, `${ path }/${ index }`, containerBytes, hint, truncated))
      : Object.fromEntries(Object.entries(value).map(([key, item]) => [
        key,
        this.collapseContainers(
          item,
          originalRecord && Object.prototype.hasOwnProperty.call(originalRecord, key) ? originalRecord[key] : item,
          `${ path }/${ this.escape(key) }`,
          containerBytes,
          hint,
          truncated,
        ),
      ]));
    if (path === '') return children;
    const size = Buffer.byteLength(this.serialize(children), 'utf8');
    if (size <= containerBytes) return children;
    this.pruneTruncatedSubtree(truncated, path);
    truncated.push({ path, bytes: Buffer.byteLength(this.serialize(original), 'utf8') });
    return `[omitted ${ Array.isArray(value) ? `array of ${ value.length } items` : 'object' }; ${ hint(path) }]`;
  }

  /**
   * Final hard cap: collapseContainers never touches the root and spares children under budget/8,
   * so many mid-sized children (or many short scalars) can still exceed `budget`. Arrays lose their
   * tail behind an omitted-count marker; objects have their largest non-control children replaced
   * by markers, then compact markers, then dropped. Falls back to an empty container, so the result
   * always fits.
   */
  private boundRoot(value: unknown, original: unknown, budget: number, hint: TruncationHint, truncated: TruncatedField[]): unknown {
    if (this.bytes(value) <= budget) return value;
    if (Array.isArray(value)) return this.boundRootArray(value, Array.isArray(original) ? original : value, budget, hint, truncated);
    if (value && typeof value === 'object') {
      const originalRecord = original && typeof original === 'object' && !Array.isArray(original)
        ? original as Record<string, unknown>
        : value as Record<string, unknown>;
      return this.boundRootObject(value as Record<string, unknown>, originalRecord, budget, hint, truncated);
    }
    const size = Buffer.byteLength(this.serialize(original), 'utf8');
    for (const marker of [`[omitted ${ typeof value } of ${ size } bytes; ${ hint('') }]`, '[omitted]']) {
      if (this.bytes(marker) > budget) continue;
      this.pruneTruncatedSubtree(truncated, '');
      truncated.push({ path: '', bytes: size });
      return marker;
    }
    return null;
  }

  private boundRootArray(items: unknown[], originalItems: unknown[], budget: number, hint: TruncationHint, truncated: TruncatedField[]): unknown[] {
    const build = (kept: number, withHint: boolean): unknown[] => {
      const omitted = items.length - kept;
      if (omitted === 0) return items.slice();
      const marker = withHint ? `[omitted ${ omitted } trailing items; ${ hint(`/${ kept }`) }]` : `[omitted ${ omitted } trailing items]`;
      return [...items.slice(0, kept), marker];
    };
    for (const withHint of [true, false]) {
      const kept = this.largestFitting(items.length, count => build(count, withHint), budget);
      if (kept === null) continue;
      if (kept < items.length) {
        this.pruneTruncatedArrayTail(truncated, kept);
        truncated.push({ path: `/${ kept }`, bytes: Buffer.byteLength(this.serialize(originalItems.slice(kept)), 'utf8') });
      }
      return build(kept, withHint);
    }
    this.pruneTruncatedSubtree(truncated, '');
    truncated.push({ path: '', bytes: Buffer.byteLength(this.serialize(originalItems), 'utf8') });
    return [];
  }

  private boundRootObject(
    record: Record<string, unknown>,
    originalRecord: Record<string, unknown>,
    budget: number,
    hint: TruncationHint,
    truncated: TruncatedField[],
  ): Record<string, unknown> {
    const sizes = new Map(Object.keys(record).map(key => [key, Buffer.byteLength(this.serialize(record[key]), 'utf8')]));
    const keysBySize = (keys: string[]) => keys.sort((left, right) => (sizes.get(right) ?? 0) - (sizes.get(left) ?? 0));
    const payloadKeys = keysBySize(Object.keys(record).filter(key => !BoundedJsonOutput.CONTROL_KEYS.has(key)));
    const marker = (key: string, compact: boolean): string => {
      const item = record[key];
      if (compact) return '[omitted]';
      const kind = Array.isArray(item) ? `array of ${ item.length } items` : item && typeof item === 'object' ? 'object' : typeof item;
      return `[omitted ${ kind }; ${ hint(`/${ this.escape(key) }`) }]`;
    };
    const build = (bounded: ReadonlySet<string>, mode: 'marker' | 'compact' | 'drop'): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(record)) {
        if (!bounded.has(key)) { out[key] = item; continue }
        if (mode === 'drop') continue;
        // Only replace when the marker is smaller, so bounding more keys never grows the result.
        const replacement = marker(key, mode === 'compact');
        out[key] = Buffer.byteLength(this.serialize(replacement), 'utf8') < (sizes.get(key) ?? 0) ? replacement : item;
      }
      return out;
    };
    const attempt = (keys: string[], mode: 'marker' | 'compact' | 'drop'): Record<string, unknown> | undefined => {
      const count = this.fewestFitting(keys.length, bounded => build(new Set(keys.slice(0, bounded)), mode), budget);
      if (count === null) return undefined;
      const bounded = new Set(keys.slice(0, count));
      const result = build(bounded, mode);
      for (const key of bounded) {
        const path = `/${ this.escape(key) }`;
        if (!(key in result) || result[key] !== record[key]) {
          this.pruneTruncatedSubtree(truncated, path);
          const originalValue = Object.prototype.hasOwnProperty.call(originalRecord, key) ? originalRecord[key] : record[key];
          truncated.push({ path, bytes: Buffer.byteLength(this.serialize(originalValue), 'utf8') });
        }
      }
      return result;
    };
    for (const mode of ['marker', 'compact', 'drop'] as const) {
      const result = attempt(payloadKeys, mode);
      if (result) return result;
    }
    // Control keys alone exceed the budget: drop the largest of those too.
    const dropped = attempt(keysBySize(Object.keys(record)), 'drop');
    if (dropped) return dropped;
    this.pruneTruncatedSubtree(truncated, '');
    truncated.push({ path: '', bytes: Buffer.byteLength(this.serialize(originalRecord), 'utf8') });
    return {};
  }

  /** Removes existing truncation entries at `path` or beneath `path/` when an ancestor container is collapsed or omitted. */
  private pruneTruncatedSubtree(truncated: TruncatedField[], path: string): void {
    const prefix = path === '' ? '/' : `${ path }/`;
    let write = 0;
    for (let read = 0; read < truncated.length; read++) {
      const entryPath = truncated[read].path;
      if (entryPath === path || entryPath.startsWith(prefix)) continue;
      truncated[write++] = truncated[read];
    }
    truncated.length = write;
  }

  /** Removes truncation entries for root-array indices `>= kept` when the array tail is omitted. */
  private pruneTruncatedArrayTail(truncated: TruncatedField[], kept: number): void {
    let write = 0;
    for (let read = 0; read < truncated.length; read++) {
      const entryPath = truncated[read].path;
      if (entryPath.startsWith('/')) {
        const slash = entryPath.indexOf('/', 1);
        const segment = slash === -1 ? entryPath.slice(1) : entryPath.slice(1, slash);
        if (/^\d+$/.test(segment) && Number(segment) >= kept) continue;
      }
      truncated[write++] = truncated[read];
    }
    truncated.length = write;
  }

  /** Largest count in [0, total] whose build fits `budget` (build size grows with count); null when even 0 does not fit. */
  private largestFitting(total: number, build: (count: number) => unknown, budget: number): number | null {
    if (this.bytes(build(0)) > budget) return null;
    let low = 0;
    let high = total;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (this.bytes(build(middle)) <= budget) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  /** Smallest count in [0, total] whose build fits `budget` (build size shrinks with count); null when even total does not fit. */
  private fewestFitting(total: number, build: (count: number) => unknown, budget: number): number | null {
    if (this.bytes(build(total)) > budget) return null;
    let low = 0;
    let high = total;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.bytes(build(middle)) <= budget) high = middle;
      else low = middle + 1;
    }
    return low;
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

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

export const V7_REPLAY_EXPORT_VERSION = 7 as const;
export const V7_REPLAY_PARSER_VERSION = 1 as const;

export const V7_REPLAY_RELATIONS = Object.freeze([
  'subjects',
  'episodes',
  'items',
  'evidence',
  'overviews',
  'skills',
  'gaps',
] as const);

export type V7ReplayRelation = (typeof V7_REPLAY_RELATIONS)[number];
export type ReadonlyJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly ReadonlyJsonValue[]
  | { readonly [key: string]: ReadonlyJsonValue };

export interface V7ReplayRawRow {
  readonly relation: V7ReplayRelation;
  readonly sourceOrdinal: number;
  readonly rawJson: string;
  readonly rawSha256: string;
  readonly value: ReadonlyJsonValue;
  readonly gapIdToken?: string;
  readonly parseIssue?: string;
}

export interface V7ReplaySourceSnapshot {
  readonly sourceLabel: string;
  readonly sourceSha256: string;
  readonly exportVersion: typeof V7_REPLAY_EXPORT_VERSION;
  readonly parserVersion: typeof V7_REPLAY_PARSER_VERSION;
  readonly rows: readonly V7ReplayRawRow[];
  readonly omissions: readonly V7ReplayOmission[];
}

export interface V7ReplayOmission {
  readonly relation: 'sent' | 'packs';
  readonly reason: string;
}

/** Immutable in-memory handle for one already-read UTF-8 export file. */
export class V7ReplayFileSource {
  readonly sha256: string;

  constructor(
    readonly label: string,
    readonly contents: string
  ) {
    if (!label.trim()) throw new Error('Replay source label is required');
    this.sha256 = createHash('sha256').update(contents, 'utf8').digest('hex');
    Object.freeze(this);
  }
}

/** Parses the exact v7 export_json file format without normalizing its rows. */
export class V7ReplaySourceParser {
  private readonly omissions: readonly V7ReplayOmission[] = Object.freeze([
    Object.freeze({
      relation: 'sent',
      reason: 'subject_memory.export_json() does not include sent rows',
    }),
    Object.freeze({
      relation: 'packs',
      reason: 'subject_memory.export_json() does not include installed pack ownership metadata',
    }),
  ]);

  parse(source: V7ReplayFileSource): V7ReplaySourceSnapshot {
    let document: unknown;
    try {
      document = JSON.parse(source.contents) as unknown;
    } catch {
      throw new Error('Invalid v7 replay source JSON');
    }

    const root = this.asRecord(document);
    const sourceScanner = new JsonTextSpanScanner(source.contents);
    if (root.version !== V7_REPLAY_EXPORT_VERSION || sourceScanner.readTopLevelValueToken('version') !== String(V7_REPLAY_EXPORT_VERSION)) {
      throw new Error(`Expected v7 replay export version ${V7_REPLAY_EXPORT_VERSION}`);
    }

    const spans = sourceScanner.readRelationRows();
    const rows: V7ReplayRawRow[] = [];
    for (const relation of V7_REPLAY_RELATIONS) {
      const parsedRows = root[relation];
      const rawRows = spans.get(relation);
      if (!Array.isArray(parsedRows) || !rawRows || parsedRows.length !== rawRows.length) {
        throw new Error(`Expected a ${relation} array in the v7 export`);
      }

      rawRows.forEach((rawJson, sourceOrdinal) => {
        const value = this.freezeJson(parsedRows[sourceOrdinal]);
        const rowScanner = new JsonTextSpanScanner(rawJson);
        const duplicateKeys = rowScanner.hasDuplicateObjectKeys();
        const issues: string[] = [];
        if (duplicateKeys) issues.push('row contains duplicate JSON object keys');
        if (rowScanner.hasLossyNumbers()) issues.push('row contains a non-integer, non-finite, or unsafe JSON number');
        const parseIssue = issues.length ? issues.join('; ') : undefined;
        const gapIdToken = relation === 'gaps' && !duplicateKeys
          ? rowScanner.readTopLevelValueToken('id')
          : undefined;
        rows.push(Object.freeze({
          relation,
          sourceOrdinal,
          rawJson,
          rawSha256: this.sha256(rawJson),
          value,
          ...(gapIdToken !== undefined ? { gapIdToken } : {}),
          ...(parseIssue ? { parseIssue } : {}),
        }));
      });
    }

    return Object.freeze({
      sourceLabel: source.label,
      sourceSha256: source.sha256,
      exportVersion: V7_REPLAY_EXPORT_VERSION,
      parserVersion: V7_REPLAY_PARSER_VERSION,
      rows: Object.freeze(rows),
      omissions: this.omissions,
    });
  }

  private asRecord(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('The v7 replay source root must be an object');
    }
    return value as Record<string, unknown>;
  }

  private freezeJson(value: unknown): ReadonlyJsonValue {
    if (Array.isArray(value)) {
      return Object.freeze(value.map((entry) => this.freezeJson(entry)));
    }
    if (value && typeof value === 'object') {
      const frozen = Object.create(null) as Record<string, ReadonlyJsonValue>;
      for (const [key, entry] of Object.entries(value)) {
        frozen[key] = this.freezeJson(entry);
      }
      return Object.freeze(frozen);
    }
    return value as ReadonlyJsonValue;
  }

  private sha256(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
  }

}

/** Finds array row slices in the source text so whitespace/key order survive. */
class JsonTextSpanScanner {
  constructor(private readonly text: string) {}

  hasLossyNumbers(): boolean {
    let position = 0;
    while (position < this.text.length) {
      const char = this.text[position];
      if (char === '"') {
        position = this.readStringEnd(position);
        continue;
      }
      if (char === '-' || /\d/.test(char)) {
        const start = position;
        while (position < this.text.length && !/[\s,\]}]/.test(this.text[position])) position++;
        const token = this.text.slice(start, position);
        if (!/^-?(0|[1-9]\d*)$/.test(token)) return true;
        const numeric = Number(token);
        if (!Number.isSafeInteger(numeric) || String(numeric) !== token) return true;
        continue;
      }
      position++;
    }
    return false;
  }

  hasDuplicateObjectKeys(): boolean {
    let position = this.skipWhitespace(0);
    if (this.text[position] !== '{') return false;
    position = this.skipWhitespace(position + 1);
    const keys = new Set<string>();
    while (this.text[position] !== '}') {
      if (this.text[position] !== '"') throw new Error('Expected an object key');
      const keyEnd = this.readStringEnd(position);
      const key = JSON.parse(this.text.slice(position, keyEnd)) as string;
      if (keys.has(key)) return true;
      keys.add(key);
      position = this.skipWhitespace(keyEnd);
      if (this.text[position] !== ':') throw new Error('Expected a key separator');
      position = this.skipWhitespace(this.readValueEnd(this.skipWhitespace(position + 1)));
      if (this.text[position] === ',') position = this.skipWhitespace(position + 1);
      else if (this.text[position] !== '}') throw new Error('Expected an object delimiter');
    }
    return false;
  }

  readTopLevelValueToken(property: string): string | undefined {
    let position = this.skipWhitespace(0);
    if (this.text[position] !== '{') return undefined;
    position = this.skipWhitespace(position + 1);
    while (this.text[position] !== '}') {
      if (this.text[position] !== '"') return undefined;
      const keyEnd = this.readStringEnd(position);
      const key = JSON.parse(this.text.slice(position, keyEnd)) as string;
      position = this.skipWhitespace(keyEnd);
      if (this.text[position] !== ':') return undefined;
      const valueStart = this.skipWhitespace(position + 1);
      const valueEnd = this.readValueEnd(valueStart);
      if (key === property) return this.text.slice(valueStart, valueEnd);
      position = this.skipWhitespace(valueEnd);
      if (this.text[position] === ',') position = this.skipWhitespace(position + 1);
      else if (this.text[position] !== '}') return undefined;
    }
    return undefined;
  }

  readRelationRows(): ReadonlyMap<V7ReplayRelation, readonly string[]> {
    const rows = new Map<V7ReplayRelation, readonly string[]>();
    const rootKeys = new Set<string>();
    let position = this.skipWhitespace(0);
    if (this.text[position] !== '{') throw new Error('Expected a JSON object');
    position = this.skipWhitespace(position + 1);

    while (this.text[position] !== '}') {
      if (this.text[position] !== '"') throw new Error('Expected an object key');
      const keyEnd = this.readStringEnd(position);
      const key = JSON.parse(this.text.slice(position, keyEnd)) as string;
      if (rootKeys.has(key)) throw new Error('Duplicate key in v7 replay export envelope');
      rootKeys.add(key);
      position = this.skipWhitespace(keyEnd);
      if (this.text[position] !== ':') throw new Error('Expected a key separator');
      const valueStart = this.skipWhitespace(position + 1);
      const valueEnd = this.readValueEnd(valueStart);
      if (this.isRelation(key)) {
        rows.set(key, this.readArray(valueStart, valueEnd));
      }
      position = this.skipWhitespace(valueEnd);
      if (this.text[position] === ',') {
        position = this.skipWhitespace(position + 1);
      } else if (this.text[position] !== '}') {
        throw new Error('Expected an object delimiter');
      }
    }

    return rows;
  }

  private readArray(start: number, end: number): readonly string[] {
    if (this.text[start] !== '[' || this.text[end - 1] !== ']') {
      throw new Error('Expected a relation array');
    }
    const rows: string[] = [];
    let position = this.skipWhitespace(start + 1);
    while (this.text[position] !== ']') {
      const rowEnd = this.readValueEnd(position);
      rows.push(this.text.slice(position, rowEnd));
      position = this.skipWhitespace(rowEnd);
      if (this.text[position] === ',') {
        position = this.skipWhitespace(position + 1);
      } else if (this.text[position] !== ']') {
        throw new Error('Expected an array delimiter');
      }
    }
    return Object.freeze(rows);
  }

  private readValueEnd(start: number): number {
    const first = this.text[start];
    if (first === '"') return this.readStringEnd(start);
    if (first === '[' || first === '{') return this.readContainerEnd(start);
    let end = start;
    while (end < this.text.length && !/[\s,\]}]/.test(this.text[end])) end++;
    if (end === start) throw new Error('Expected a JSON value');
    return end;
  }

  private readContainerEnd(start: number): number {
    const stack: string[] = [this.text[start] === '[' ? ']' : '}'];
    let position = start + 1;
    while (position < this.text.length && stack.length > 0) {
      const char = this.text[position];
      if (char === '"') {
        position = this.readStringEnd(position);
        continue;
      }
      if (char === '[') stack.push(']');
      else if (char === '{') stack.push('}');
      else if (char === ']' || char === '}') {
        if (stack.pop() !== char) throw new Error('Mismatched JSON container');
        if (stack.length === 0) return position + 1;
      }
      position++;
    }
    throw new Error('Unclosed JSON container');
  }

  private readStringEnd(start: number): number {
    let position = start + 1;
    while (position < this.text.length) {
      const char = this.text[position];
      if (char === '"') return position + 1;
      if (char === '\\') position++;
      position++;
    }
    throw new Error('Unclosed JSON string');
  }

  private skipWhitespace(start: number): number {
    let position = start;
    while (position < this.text.length && /\s/.test(this.text[position])) position++;
    return position;
  }

  private isRelation(value: string): value is V7ReplayRelation {
    return (V7_REPLAY_RELATIONS as readonly string[]).includes(value);
  }
}

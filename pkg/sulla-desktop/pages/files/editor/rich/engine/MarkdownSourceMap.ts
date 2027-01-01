// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MarkdownSourceRange } from './MarkdownSchema';

export type MarkdownSourceKind = 'markdown' | 'sulla' | 'text';
export type MarkdownEntryKind = 'block' | 'text' | 'tableCell' | 'opaque' | 'checkbox';

export interface MarkdownTextOffset {
  from: number;
  to: number;
}

export interface MarkdownMarkSource {
  type: string;
  delimiter: string;
  sourceRange: MarkdownSourceRange;
}

export interface MarkdownSourceEntry {
  kind: MarkdownEntryKind;
  nodeType: string;
  sourceRange: MarkdownSourceRange;
  pmFrom: number;
  pmTo: number;
  raw: string;
  value?: string;
  offsets?: MarkdownTextOffset[];
  marks?: MarkdownMarkSource[];
  linePrefix?: string;
  continuationPrefix?: string;
  metadata?: Record<string, unknown>;
}

export interface MarkdownMappedRange {
  sourceRange: MarkdownSourceRange;
  pmFrom: number;
  pmTo: number;
  entry: MarkdownSourceEntry;
}

/** Maps ProseMirror UTF-16 positions to exact source offsets, including escapes and entities. */
export class MarkdownSourceMap {
  private readonly mappedEntries: MarkdownSourceEntry[] = [];
  readonly eol: string;

  constructor(readonly source: string, readonly kind: MarkdownSourceKind) {
    this.eol = this.detectEol(source);
  }

  add(entry: MarkdownSourceEntry): void {
    this.mappedEntries.push(entry);
  }

  entries(): readonly MarkdownSourceEntry[] {
    return this.mappedEntries;
  }

  sourceRangeForText(sourceFrom: number, sourceTo: number): MarkdownMappedRange | null {
    for (const entry of this.mappedEntries) {
      if (entry.kind !== 'text' || !entry.offsets) continue;
      const first = entry.offsets.findIndex(offset => offset.from <= sourceFrom && sourceFrom < offset.to);
      const last = entry.offsets.findIndex(offset => offset.from < sourceTo && sourceTo <= offset.to);
      if (first < 0 || last < first) continue;
      const firstOffset = entry.offsets[first];
      const lastOffset = entry.offsets[last];
      if (firstOffset.from !== sourceFrom || lastOffset.to !== sourceTo) continue;
      return { sourceRange: { from: sourceFrom, to: sourceTo }, pmFrom: entry.pmFrom + first, pmTo: entry.pmFrom + last + 1, entry };
    }
    return null;
  }

  pmRangeForSource(sourceFrom: number, sourceTo: number, nodeType?: string): MarkdownMappedRange | null {
    for (const entry of this.mappedEntries) {
      if (nodeType && entry.nodeType !== nodeType) continue;
      if (sourceFrom < entry.sourceRange.from || sourceTo > entry.sourceRange.to) continue;
      if (entry.offsets) {
        const start = this.pmBoundaryAtSource(entry, sourceFrom, -1);
        const end = this.pmBoundaryAtSource(entry, sourceTo, 1);
        if (start !== null && end !== null) {
          return { sourceRange: { from: sourceFrom, to: sourceTo }, pmFrom: start, pmTo: end, entry };
        }
      }
      if (entry.kind === 'tableCell' && sourceFrom === entry.sourceRange.from && sourceTo === entry.sourceRange.to) {
        return { sourceRange: { from: sourceFrom, to: sourceTo }, pmFrom: entry.pmFrom, pmTo: entry.pmTo, entry };
      }
    }
    return null;
  }

  sourceRangeForPm(from: number, to: number): MarkdownMappedRange | null {
    for (const entry of this.mappedEntries) {
      if (entry.kind !== 'text' || !entry.offsets || from < entry.pmFrom || to > entry.pmTo) continue;
      const localFrom = from - entry.pmFrom;
      const localTo = to - entry.pmFrom;
      const sourceFrom = localFrom < entry.offsets.length ? entry.offsets[localFrom].from : entry.sourceRange.to;
      const sourceTo = localTo > 0 ? entry.offsets[localTo - 1].to : sourceFrom;
      return { sourceRange: { from: sourceFrom, to: sourceTo }, pmFrom: from, pmTo: to, entry };
    }
    for (const entry of this.mappedEntries) {
      if (entry.kind === 'tableCell' && from >= entry.pmFrom && to <= entry.pmTo) {
        return { sourceRange: entry.sourceRange, pmFrom: entry.pmFrom, pmTo: entry.pmTo, entry };
      }
    }
    return null;
  }

  textRangeForBlock(block: string, text: string): MarkdownMappedRange | null {
    const blockStart = this.source.indexOf(block);
    if (blockStart < 0) return null;
    const textStart = block.indexOf(text);
    if (textStart < 0) return null;
    return this.sourceRangeForText(blockStart + textStart, blockStart + textStart + text.length);
  }

  entriesOfType(nodeType: string): MarkdownSourceEntry[] {
    return this.mappedEntries.filter(entry => entry.nodeType === nodeType);
  }

  topLevelBlocks(): MarkdownSourceEntry[] {
    const blocks = this.mappedEntries.filter(entry => entry.kind === 'block');
    return blocks.filter((entry) => !blocks.some((parent) => {
      if (entry === parent) return false;
      const sourceContains = parent.sourceRange.from <= entry.sourceRange.from && parent.sourceRange.to >= entry.sourceRange.to;
      const pmContains = parent.pmFrom <= entry.pmFrom && parent.pmTo >= entry.pmTo;
      const strict = parent.sourceRange.from < entry.sourceRange.from || parent.sourceRange.to > entry.sourceRange.to
        || parent.pmFrom < entry.pmFrom || parent.pmTo > entry.pmTo;
      return sourceContains && pmContains && strict;
    })).sort((left, right) => left.sourceRange.from - right.sourceRange.from);
  }

  splice(
    nextSource: string,
    oldSourceRange: MarkdownSourceRange,
    newSourceRange: MarkdownSourceRange,
    oldPmRange: { from: number; to: number },
    newPmRange: { from: number; to: number },
    inserted: MarkdownSourceMap,
  ): MarkdownSourceMap {
    const nextMap = new MarkdownSourceMap(nextSource, this.kind);
    const sourceDelta = newSourceRange.to - oldSourceRange.to;
    const pmDelta = newPmRange.to - oldPmRange.to;
    for (const entry of this.mappedEntries) {
      if (entry.sourceRange.to <= oldSourceRange.from && entry.pmTo <= oldPmRange.from) {
        nextMap.add(entry);
      } else if (entry.sourceRange.from >= oldSourceRange.to && entry.pmFrom >= oldPmRange.to) {
        nextMap.add(this.shiftEntry(entry, sourceDelta, pmDelta));
      }
    }
    for (const entry of inserted.mappedEntries) nextMap.add(this.shiftEntry(entry, oldSourceRange.from, oldPmRange.from));
    return nextMap;
  }

  linePrefix(offset: number): string {
    const previous = offset > 0
      ? Math.max(this.source.lastIndexOf('\n', offset - 1), this.source.lastIndexOf('\r', offset - 1))
      : -1;
    const lineStart = previous + 1;
    const raw = this.source.slice(lineStart, offset);
    return /^[\t >+*\d.)-]*$/.test(raw) ? raw : '';
  }

  continuationPrefix(offset: number): string {
    const prefix = this.linePrefix(offset);
    const listMarker = /(?:^|[ >])((?:[-+*])|(?:\d+[.)]))([ \t]+)$/.exec(`${ prefix } `);
    if (!listMarker) return prefix;
    const marker = listMarker[1];
    const markerStart = prefix.lastIndexOf(marker);
    return `${ prefix.slice(0, markerStart) }${ ' '.repeat(marker.length + 1) }`;
  }

  escapeText(text: string, tableCell = false, continuationPrefix = '', eol = this.eol): string {
    let result = text;
    if (this.kind !== 'text') {
      result = result.replace(/\\/g, '\\\\');
      if (tableCell) {
        result = result.replace(/\|/g, '\\|');
      }
      result = result.replace(/\*([^\s*](?:[^*]*?[^\s*])?)\*/g, '\\*$1\\*');
      result = result.replace(/_([^\s_](?:[^_]*?[^\s_])?)_/g, '\\_$1\\_');
      result = result.replace(/~~([^\s~](?:[^~]*?[^\s~])?)~~/g, '\\~~$1\\~~');
      result = result.replace(/(`+)([^`\r\n]+)\1/g, '\\$1$2\\$1');
      result = result.replace(/(!?)\[([^\]]+)\](?=\(|\[)/g, (_, image: string, label: string) => `${ image }\\[${ label }\\]`);
      result = result.replace(/<(?=(?:https?:\/\/|mailto:|[^ <>@]+@)[^>]*>)/gi, '\\<');
      result = result.replace(/&(?:(?:#\d+|#x[\da-f]+|[a-z][\da-z]+));/gi, match => `\\${ match }`);
      if (tableCell) result = result.replace(/<br\s*\/?\s*>/gi, '&lt;br&gt;');
      result = result.split(/\r\n|\r|\n/).map((line) => {
        if (/^ {0,3}#{1,6}(?:\s|$)/.test(line)) return line.replace(/^ {0,3}#/, '\\#');
        if (/^ {0,3}>/.test(line)) return line.replace(/^ {0,3}>/, '\\>');
        if (/^ {0,3}(?:[-+*]|\d+[.)])(?:\s|$)/.test(line)) return line.replace(/^ {0,3}([-+*]|\d+[.)])/, marker => `\\${ marker }`);
        if (/^ {0,3}(?:`{3,}|~{3,})/.test(line)) return line.replace(/^ {0,3}([`~])/, '\\$1');
        return line;
      }).join(`${ eol }${ continuationPrefix }`);
    } else {
      result = result.split(/\r\n|\r|\n/).join(`${ eol }${ continuationPrefix }`);
    }
    return result;
  }

  private detectEol(source: string): string {
    const crlf = (source.match(/\r\n/g) ?? []).length;
    const withoutCrlf = source.replace(/\r\n/g, '');
    const lf = (withoutCrlf.match(/\n/g) ?? []).length;
    const cr = (withoutCrlf.match(/\r/g) ?? []).length;
    if (crlf >= lf && crlf >= cr && crlf > 0) return '\r\n';
    if (cr > lf && cr > 0) return '\r';
    return '\n';
  }

  private pmBoundaryAtSource(entry: MarkdownSourceEntry, sourceOffset: number, side: -1 | 1): number | null {
    const offsets = entry.offsets ?? [];
    for (let index = 0; index < offsets.length; index += 1) {
      const offset = offsets[index];
      if (sourceOffset === offset.from) return entry.pmFrom + index;
      if (sourceOffset === offset.to) return entry.pmFrom + index + 1;
    }
    if (sourceOffset === entry.sourceRange.from) return entry.pmFrom;
    if (sourceOffset === entry.sourceRange.to) return entry.pmTo;
    if (side === -1) {
      const index = offsets.findIndex(offset => sourceOffset < offset.from);
      return index >= 0 ? entry.pmFrom + index : null;
    }
    const index = offsets.findIndex(offset => sourceOffset <= offset.to);
    return index >= 0 ? entry.pmFrom + index + 1 : null;
  }

  private shiftEntry(entry: MarkdownSourceEntry, sourceDelta: number, pmDelta: number): MarkdownSourceEntry {
    const metadata = entry.metadata ? { ...entry.metadata } : undefined;
    const tableRange = metadata?.tableRange as MarkdownSourceRange | undefined;
    if (tableRange) metadata!.tableRange = { from: tableRange.from + sourceDelta, to: tableRange.to + sourceDelta };
    return {
      ...entry,
      sourceRange: { from: entry.sourceRange.from + sourceDelta, to: entry.sourceRange.to + sourceDelta },
      pmFrom: entry.pmFrom + pmDelta,
      pmTo: entry.pmTo + pmDelta,
      offsets: entry.offsets?.map(offset => ({ from: offset.from + sourceDelta, to: offset.to + sourceDelta })),
      marks: entry.marks?.map(mark => ({ ...mark, sourceRange: { from: mark.sourceRange.from + sourceDelta, to: mark.sourceRange.to + sourceDelta } })),
      metadata,
    };
  }
}

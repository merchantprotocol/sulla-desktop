// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { Mapping } from 'prosemirror-transform';
import { EditorState, Plugin, PluginKey, TextSelection, type Transaction } from 'prosemirror-state';

import { MarkdownAstAdapter } from './MarkdownAstAdapter';
import { MarkdownSchema } from './MarkdownSchema';
import { MarkdownSourceMap, type MarkdownSourceKind } from './MarkdownSourceMap';
import { MarkdownSourceSplicer, type DirtyRange } from './MarkdownSourceSplicer';

export interface RichDocumentLoadResult {
  doc: ProseMirrorNode;
  sourceMap: MarkdownSourceMap;
}

/**
 * Byte-preserving markdown document engine. `load` owns the original source;
 * commands mark the smallest source-backed range they know before `serialize`.
 */
export class RichDocumentEngine {
  private readonly parser: MarkdownAstAdapter;
  private readonly splicer: MarkdownSourceSplicer;
  private readonly dirtyKey = new PluginKey<DirtyPluginState>('sullaMarkdownDirtyRanges');
  private readonly remoteMeta = { name: 'sullaMarkdownRemoteSource' };
  private source = '';
  private sourceMap: MarkdownSourceMap | null = null;
  private explicitDirty: DirtyRange[] = [];

  constructor(
    private readonly schema = MarkdownSchema,
    parser?: MarkdownAstAdapter,
    splicer = new MarkdownSourceSplicer(),
  ) {
    this.parser = parser ?? new MarkdownAstAdapter(schema);
    this.splicer = splicer;
  }

  load(source: string, kind: MarkdownSourceKind = 'markdown'): RichDocumentLoadResult {
    const parsed = this.parser.parse(source, kind);
    this.source = source;
    this.sourceMap = parsed.sourceMap;
    this.explicitDirty = [];
    return parsed;
  }

  serialize(state: EditorState): string {
    if (!this.sourceMap) throw new Error('Load a source string before serializing');
    const pluginState = this.dirtyKey.getState(state);
    const ranges = [...(pluginState?.ranges ?? []), ...this.explicitDirty.map(range => this.toOriginalRange(range, pluginState?.mapping))];
    const deduplicated = this.uniqueRanges(ranges);
    if (!deduplicated.length) return this.source;
    const mapping = pluginState?.mapping ?? new Mapping();
    return this.splicer.serialize(this.sourceMap, state, deduplicated, (position, association) => mapping.map(position, association));
  }

  markDirty(from: number, to: number): void {
    this.explicitDirty.push({ from: Math.min(from, to), to: Math.max(from, to) });
  }

  get loadSourceMap(): MarkdownSourceMap {
    if (!this.sourceMap) throw new Error('Load a source string before accessing its source map');
    return this.sourceMap;
  }

  dirtyTrackingPlugin(): Plugin {
    return new Plugin<DirtyPluginState>({
      key: this.dirtyKey,
      state: {
        init: () => ({ mapping: new Mapping(), ranges: [] }),
        apply: (transaction, previous) => this.applyDirtyTransaction(transaction, previous),
      },
    });
  }

  applyRemote(prevSource: string, nextSource: string, state: EditorState): Transaction {
    if (this.source !== prevSource) this.load(prevSource);
    const oldMap = this.sourceMap;
    const parsed = this.parser.parse(nextSource, oldMap?.kind ?? 'markdown');
    const change = this.sourceChange(prevSource, nextSource);
    const oldSourceOffset = oldMap?.sourceRangeForPm(state.selection.head, state.selection.head)?.sourceRange.from ?? 0;
    const mappedOffset = this.mapRemoteOffset(oldSourceOffset, change);
    const mappedPosition = parsed.sourceMap.pmRangeForSource(mappedOffset, mappedOffset)?.pmFrom ?? 0;
    const transaction = state.tr.replaceWith(0, state.doc.content.size, parsed.doc.content);
    transaction.setSelection(TextSelection.near(transaction.doc.resolve(Math.min(mappedPosition, transaction.doc.content.size)), state.selection.empty ? 1 : state.selection.anchor <= state.selection.head ? 1 : -1));
    transaction.setMeta(this.remoteMeta, true);
    this.source = nextSource;
    this.sourceMap = parsed.sourceMap;
    this.explicitDirty = [];
    return transaction;
  }

  private applyDirtyTransaction(transaction: Transaction, previous: DirtyPluginState): DirtyPluginState {
    if (transaction.getMeta(this.remoteMeta)) return { mapping: new Mapping(), ranges: [] };
    const ranges = [...previous.ranges];
    const before = previous.mapping.invert();
    transaction.mapping.maps.forEach((stepMap, index) => {
      const preceding = transaction.mapping.slice(0, index).invert();
      stepMap.forEach((oldFrom, oldTo) => {
        const currentFrom = preceding.map(oldFrom, -1);
        const currentTo = preceding.map(oldTo, 1);
        ranges.push({ from: before.map(currentFrom, -1), to: before.map(currentTo, 1) });
      });
      const step = transaction.steps[index] as { from?: number; to?: number } | undefined;
      if (stepMap.ranges.length === 0 && typeof step?.from === 'number' && typeof step.to === 'number') {
        const currentFrom = preceding.map(step.from, -1);
        const currentTo = preceding.map(step.to, 1);
        ranges.push({ from: before.map(currentFrom, -1), to: before.map(currentTo, 1) });
      }
    });
    const mapping = previous.mapping.copy();
    mapping.appendMapping(transaction.mapping);
    return { mapping, ranges: this.uniqueRanges(ranges) };
  }

  private toOriginalRange(range: DirtyRange, mapping?: Mapping): DirtyRange {
    if (!mapping) return range;
    const inverse = mapping.invert();
    return { from: inverse.map(range.from, -1), to: inverse.map(range.to, 1) };
  }

  private uniqueRanges(ranges: DirtyRange[]): DirtyRange[] {
    const unique = new Map<string, DirtyRange>();
    for (const range of ranges) {
      const from = Math.min(range.from, range.to);
      const to = Math.max(range.from, range.to);
      unique.set(`${ from }:${ to }`, { from, to });
    }
    return [...unique.values()];
  }

  private sourceChange(before: string, after: string): { from: number; oldTo: number; newTo: number } {
    let from = 0;
    while (from < before.length && from < after.length && before[from] === after[from]) from += 1;
    let oldTo = before.length;
    let newTo = after.length;
    while (oldTo > from && newTo > from && before[oldTo - 1] === after[newTo - 1]) {
      oldTo -= 1;
      newTo -= 1;
    }
    return { from, oldTo, newTo };
  }

  private mapRemoteOffset(offset: number, change: { from: number; oldTo: number; newTo: number }): number {
    if (offset <= change.from) return offset;
    if (offset >= change.oldTo) return offset + change.newTo - change.oldTo;
    return change.newTo;
  }
}

interface DirtyPluginState {
  mapping: Mapping;
  ranges: DirtyRange[];
}

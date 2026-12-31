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
import { TrailingEditableLinePolicy } from './TrailingEditableLinePolicy';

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
  private readonly trailingEditableLinePolicy: TrailingEditableLinePolicy;
  private readonly remoteMeta = 'sullaMarkdownRemoteSource';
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
    this.trailingEditableLinePolicy = new TrailingEditableLinePolicy(schema);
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
    const inverse = mapping.invert();
    return this.splicer.serialize(
      this.sourceMap,
      state,
      deduplicated,
      (position, association) => mapping.map(position, association),
      (position, association) => inverse.map(position, association),
    );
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

  trailingEditableLinePlugin(): Plugin {
    return this.trailingEditableLinePolicy.plugin();
  }

  ensureTrailingEditableLines(state: EditorState): EditorState {
    return this.trailingEditableLinePolicy.ensure(state);
  }

  applyRemote(prevSource: string, nextSource: string, state: EditorState): Transaction {
    const previousSource = this.source;
    const previousMap = this.sourceMap;
    const dirtyState = this.dirtyKey.getState(state);
    const baseSelection = dirtyState?.mapping.invert().map(state.selection.head) ?? state.selection.head;
    const previousSelectionOffset = previousMap?.sourceRangeForPm(baseSelection, baseSelection)?.sourceRange.from ?? 0;
    const sourceWasAligned = previousSource === prevSource;
    const previousToLoadedChange = sourceWasAligned ? undefined : this.sourceChange(previousSource, prevSource);
    const loaded = this.load(prevSource, previousMap?.kind ?? 'markdown');
    const oldMap = loaded.sourceMap;
    const change = this.sourceChange(prevSource, nextSource);
    const oldSelectionOffset = previousToLoadedChange
      ? this.mapRemoteOffset(previousSelectionOffset, previousToLoadedChange)
      : previousSelectionOffset;
    const mappedOffset = this.mapRemoteOffset(oldSelectionOffset, change);
    if (!sourceWasAligned || !loaded.doc.eq(state.doc)) {
      const parsed = this.parser.parse(nextSource, oldMap.kind);
      const mappedPosition = parsed.sourceMap.pmRangeForSource(mappedOffset, mappedOffset)?.pmFrom ?? 0;
      const transaction = state.tr.replaceWith(0, state.doc.content.size, parsed.doc.content);
      transaction.setSelection(TextSelection.near(transaction.doc.resolve(Math.min(mappedPosition, transaction.doc.content.size)), state.selection.empty ? 1 : state.selection.anchor <= state.selection.head ? 1 : -1));
      transaction.setMeta(this.remoteMeta, true);
      this.source = nextSource;
      this.sourceMap = parsed.sourceMap;
      this.explicitDirty = [];
      return transaction;
    }
    const region = this.affectedRegion(oldMap, change, state.doc.content.size, prevSource.length);
    const newRegionTo = Math.max(region.source.from, Math.min(nextSource.length, region.source.to + change.newTo - change.oldTo));
    const fragment = nextSource.slice(region.source.from, newRegionTo);
    const parsed = this.parser.parse(fragment, oldMap.kind);
    const newSourceMap = oldMap.splice(
      nextSource,
      region.source,
      { from: region.source.from, to: newRegionTo },
      region.pm,
      { from: region.pm.from, to: region.pm.from + parsed.doc.content.size },
      parsed.sourceMap,
    );
    const mappedPosition = newSourceMap.pmRangeForSource(mappedOffset, mappedOffset)?.pmFrom ?? region.pm.from;
    const transaction = state.tr.replaceWith(region.pm.from, region.pm.to, parsed.doc.content);
    transaction.setSelection(TextSelection.near(transaction.doc.resolve(Math.min(mappedPosition, transaction.doc.content.size)), state.selection.empty ? 1 : state.selection.anchor <= state.selection.head ? 1 : -1));
    transaction.setMeta(this.remoteMeta, true);
    this.source = nextSource;
    this.sourceMap = newSourceMap;
    this.explicitDirty = [];
    return transaction;
  }

  private applyDirtyTransaction(transaction: Transaction, previous: DirtyPluginState): DirtyPluginState {
    if (transaction.getMeta(this.remoteMeta)) return { mapping: new Mapping(), ranges: [] };
    if (this.trailingEditableLinePolicy.isMaintenanceTransaction(transaction)) {
      const mapping = new Mapping();
      mapping.appendMapping(previous.mapping);
      mapping.appendMapping(transaction.mapping);
      return { mapping, ranges: [...previous.ranges] };
    }
    const ranges = [...previous.ranges];
    const before = previous.mapping.invert();
    transaction.mapping.maps.forEach((stepMap, index) => {
      const preceding = transaction.mapping.slice(0, index).invert();
      let mappedAny = false;
      stepMap.forEach((oldFrom, oldTo) => {
        mappedAny = true;
        const currentFrom = preceding.map(oldFrom, -1);
        const currentTo = preceding.map(oldTo, 1);
        ranges.push({ from: before.map(currentFrom, -1), to: before.map(currentTo, 1) });
      });
      const step = transaction.steps[index] as { from?: number; to?: number } | undefined;
      if (!mappedAny && typeof step?.from === 'number' && typeof step.to === 'number') {
        const currentFrom = preceding.map(step.from, -1);
        const currentTo = preceding.map(step.to, 1);
        ranges.push({ from: before.map(currentFrom, -1), to: before.map(currentTo, 1) });
      }
    });
    const mapping = new Mapping();
    mapping.appendMapping(previous.mapping);
    mapping.appendMapping(transaction.mapping);
    return { mapping, ranges: this.uniqueRanges(ranges) };
  }

  private toOriginalRange(range: DirtyRange, mapping?: Mapping): DirtyRange {
    if (!mapping) return range;
    const inverse = mapping.invert();
    return { from: inverse.map(range.from, -1), to: inverse.map(range.to, 1) };
  }

  private uniqueRanges(ranges: DirtyRange[]): DirtyRange[] {
    const ordered = ranges.map(range => ({ from: Math.min(range.from, range.to), to: Math.max(range.from, range.to) }))
      .sort((left, right) => left.from - right.from || left.to - right.to);
    const merged: DirtyRange[] = [];
    for (const range of ordered) {
      const previous = merged.at(-1);
      if (previous && (range.from < previous.to || (range.from === previous.from && range.to === previous.to))) {
        previous.to = Math.max(previous.to, range.to);
      } else {
        merged.push({ ...range });
      }
    }
    return merged;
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

  private affectedRegion(sourceMap: MarkdownSourceMap, change: { from: number; oldTo: number; newTo: number }, docSize: number, sourceLength: number): {
    source: { from: number; to: number };
    pm: { from: number; to: number };
  } {
    const blocks = sourceMap.topLevelBlocks();
    const affected = blocks.filter(entry => entry.sourceRange.from <= change.oldTo && entry.sourceRange.to >= change.from);
    if (affected.length) {
      return {
        source: { from: affected[0].sourceRange.from, to: affected[affected.length - 1].sourceRange.to },
        pm: { from: affected[0].pmFrom, to: affected[affected.length - 1].pmTo },
      };
    }
    const left = blocks.filter(entry => entry.sourceRange.to <= change.from).at(-1);
    const right = blocks.find(entry => entry.sourceRange.from >= change.oldTo);
    if (left && right) return { source: { from: left.sourceRange.from, to: right.sourceRange.to }, pm: { from: left.pmFrom, to: right.pmTo } };
    if (left) return { source: { from: left.sourceRange.from, to: sourceLength }, pm: { from: left.pmFrom, to: docSize } };
    if (right) return { source: { from: 0, to: right.sourceRange.to }, pm: { from: 0, to: right.pmTo } };
    return { source: { from: 0, to: sourceLength }, pm: { from: 0, to: docSize } };
  }
}

interface DirtyPluginState {
  mapping: Mapping;
  ranges: DirtyRange[];
}

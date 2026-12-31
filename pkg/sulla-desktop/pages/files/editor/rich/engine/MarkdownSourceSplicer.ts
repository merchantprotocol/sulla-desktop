// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { EditorState } from 'prosemirror-state';

import type { MarkdownSourceEntry, MarkdownSourceMap } from './MarkdownSourceMap';

export interface DirtyRange {
  from: number;
  to: number;
}

interface SourcePatch {
  from: number;
  to: number;
  text: string;
}

/** Splices serialized dirty leaves into the source rather than formatting whole blocks. */
export class MarkdownSourceSplicer {
  serialize(sourceMap: MarkdownSourceMap, state: EditorState, dirtyRanges: DirtyRange[], mapPosition: (position: number, association: number) => number): string {
    if (!dirtyRanges.length) return sourceMap.source;
    const patches: SourcePatch[] = [];
    for (const range of dirtyRanges) {
      const mapped = sourceMap.sourceRangeForPm(range.from, range.to);
      if (!mapped) continue;
      const currentFrom = mapPosition(range.from, -1);
      const currentTo = mapPosition(range.to, 1);
      const rawText = state.doc.textBetween(currentFrom, currentTo, '\n', '\n');
      const text = sourceMap.escapeText(rawText, mapped.entry.kind === 'tableCell', mapped.entry.continuationPrefix ?? '');
      const decorated = this.applyAddedMarks(text, mapped.entry, state, currentFrom);
      patches.push({ from: mapped.sourceRange.from, to: mapped.sourceRange.to, text: decorated });
    }
    patches.push(...this.checkboxPatches(sourceMap, state));
    return this.applyPatches(sourceMap.source, this.deduplicate(patches));
  }

  private applyAddedMarks(text: string, entry: MarkdownSourceEntry, state: EditorState, currentFrom: number): string {
    if (currentFrom > state.doc.content.size) return text;
    const resolved = state.doc.resolve(currentFrom);
    const current = resolved.nodeAfter?.marks ?? resolved.nodeBefore?.marks ?? resolved.marks();
    const original = new Set((entry.marks ?? []).map(mark => mark.type));
    const added = current.filter(mark => !original.has(mark.type.name));
    let output = text;
    for (const mark of added) {
      const delimiter = String(mark.attrs.delimiter ?? '');
      if (!delimiter) continue;
      output = `${ delimiter }${ output }${ delimiter }`;
    }
    return output;
  }

  private checkboxPatches(sourceMap: MarkdownSourceMap, state: EditorState): SourcePatch[] {
    const patches: SourcePatch[] = [];
    const checkedByRange = new Map<string, boolean | null>();
    state.doc.descendants((node) => {
      if (node.type.name !== 'listItem' || !node.attrs.checkboxRange) return;
      const range = node.attrs.checkboxRange as { from: number; to: number };
      checkedByRange.set(`${ range.from }:${ range.to }`, node.attrs.checked as boolean | null);
    });
    for (const entry of sourceMap.entries()) {
      if (entry.kind !== 'checkbox') continue;
      const key = `${ entry.sourceRange.from }:${ entry.sourceRange.to }`;
      if (!checkedByRange.has(key)) continue;
      const wasChecked = entry.metadata?.checked === true;
      const isChecked = checkedByRange.get(key) === true;
      if (wasChecked !== isChecked) patches.push({ from: entry.sourceRange.from, to: entry.sourceRange.to, text: isChecked ? 'x' : ' ' });
    }
    return patches;
  }

  private deduplicate(patches: SourcePatch[]): SourcePatch[] {
    const byRange = new Map<string, SourcePatch>();
    for (const patch of patches) byRange.set(`${ patch.from }:${ patch.to }`, patch);
    return [...byRange.values()].sort((left, right) => right.from - left.from || right.to - left.to);
  }

  private applyPatches(source: string, patches: SourcePatch[]): string {
    let output = source;
    for (const patch of patches) output = `${ output.slice(0, patch.from) }${ patch.text }${ output.slice(patch.to) }`;
    return output;
  }
}

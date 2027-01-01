// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Node as ProseMirrorNode } from 'prosemirror-model';
import type { EditorState } from 'prosemirror-state';

import type { MarkdownSourceEntry, MarkdownSourceMap } from './MarkdownSourceMap';
import type { MarkdownSourceRange } from './MarkdownSchema';

export interface DirtyRange {
  from: number;
  to: number;
}

interface SourcePatch {
  from: number;
  to: number;
  text: string;
  pmFrom?: number;
  pmTo?: number;
  structural?: boolean;
}

interface PositionedNode {
  node: ProseMirrorNode;
  pos: number;
}

/** Splices serialized dirty leaves and structural edits into the original source. */
export class MarkdownSourceSplicer {
  serialize(
    sourceMap: MarkdownSourceMap,
    state: EditorState,
    dirtyRanges: DirtyRange[],
    mapPosition: (position: number, association: number) => number,
    unmapPosition: (position: number, association: number) => number = (position) => position,
  ): string {
    if (!dirtyRanges.length) return sourceMap.source;

    const patches: SourcePatch[] = [];
    const structural: SourcePatch[] = [];
    const serializedBlocks = new Set<ProseMirrorNode>();
    const ranges = this.mergeDirtyRanges(dirtyRanges);
    for (const range of ranges) {
      const currentFrom = mapPosition(range.from, -1);
      const currentTo = mapPosition(range.to, 1);
      const blockInsertion = range.from === range.to
        && currentTo > currentFrom
        && !this.isInlineRange(state, currentFrom, currentTo);
      let mapped = blockInsertion || this.isCodeBlockRange(state, currentFrom, currentTo)
        ? null
        : sourceMap.sourceRangeForPm(range.from, range.to);
      if (mapped && this.topLevelStructureChanged(sourceMap, state, mapped.sourceRange, currentFrom)) mapped = null;

      if (mapped) {
        const patch = this.inlinePatch(sourceMap, state, range, mapped, currentFrom, currentTo, mapPosition, unmapPosition);
        if (patch) patches.push(patch);
        continue;
      }

      const patch = this.structuralPatch(sourceMap, state, range, currentFrom, currentTo, mapPosition, unmapPosition, ranges, serializedBlocks);
      if (patch) structural.push(patch);
    }

    for (const patch of patches) {
      if (structural.some(block => this.overlaps(block, patch))) continue;
      structural.push(patch);
    }
    structural.push(...this.checkboxPatches(sourceMap, state).filter(patch => !structural.some(block => this.overlaps(block, patch))));
    return this.applyPatches(sourceMap.source, this.deduplicate(structural));
  }

  private inlinePatch(
    sourceMap: MarkdownSourceMap,
    state: EditorState,
    dirtyRange: DirtyRange,
    mapped: { sourceRange: MarkdownSourceRange; pmFrom: number; pmTo: number; entry: MarkdownSourceEntry },
    currentFrom: number,
    currentTo: number,
    mapPosition: (position: number, association: number) => number,
    unmapPosition: (position: number, association: number) => number,
  ): SourcePatch {
    let sourceFrom = mapped.sourceRange.from;
    let sourceTo = mapped.sourceRange.to;
    let renderFrom = currentFrom;
    let renderTo = currentTo;

    for (const originalMark of mapped.entry.marks ?? []) {
      if (this.rangeHasMark(state, currentFrom, currentTo, originalMark.type, originalMark.sourceRange)) continue;
      const markEntries = sourceMap.entries().filter(entry => entry.kind === 'text'
        && entry.marks?.some(mark => mark.type === originalMark.type
          && mark.sourceRange.from === originalMark.sourceRange.from
          && mark.sourceRange.to === originalMark.sourceRange.to));
      if (!markEntries.length) continue;
      const originalFrom = Math.min(...markEntries.map(entry => entry.pmFrom));
      const originalTo = Math.max(...markEntries.map(entry => entry.pmTo));
      sourceFrom = Math.min(sourceFrom, originalMark.sourceRange.from);
      sourceTo = Math.max(sourceTo, originalMark.sourceRange.to);
      renderFrom = Math.min(renderFrom, mapPosition(originalFrom, -1));
      renderTo = Math.max(renderTo, mapPosition(originalTo, 1));
    }

    const continuationPrefix = mapped.entry.continuationPrefix ?? '';
    const tableCell = state.doc.resolve(Math.min(currentFrom, state.doc.content.size)).parent.type.name === 'tableCell';
    const text = this.serializeInlineRange(sourceMap, state, renderFrom, renderTo, sourceFrom, sourceTo, unmapPosition, continuationPrefix, tableCell);
    return { from: sourceFrom, to: sourceTo, text, pmFrom: renderFrom, pmTo: renderTo };
  }

  private structuralPatch(
    sourceMap: MarkdownSourceMap,
    state: EditorState,
    dirtyRange: DirtyRange,
    currentFrom: number,
    currentTo: number,
    mapPosition: (position: number, association: number) => number,
    unmapPosition: (position: number, association: number) => number,
    allDirtyRanges: DirtyRange[],
    serializedBlocks: Set<ProseMirrorNode>,
  ): SourcePatch | null {
    const blocks = [...sourceMap.topLevelBlocks()];
    const touched = blocks.filter(entry => dirtyRange.from < dirtyRange.to
      ? entry.pmFrom < dirtyRange.to && entry.pmTo > dirtyRange.from
      : entry.pmFrom < dirtyRange.from && entry.pmTo > dirtyRange.from);

    if (!touched.length) return this.insertTopLevelBlocks(sourceMap, state, dirtyRange, currentFrom, currentTo, unmapPosition, allDirtyRanges, serializedBlocks);

    const first = touched[0];
    const last = touched[touched.length - 1];
    const positioned = this.positionedTopLevelNodes(state);
    const candidates = positioned.filter(({ node, pos }) => {
      if (touched.some(entry => this.nodeHasSourceRange(node, entry.sourceRange))) return true;
      const range = node.attrs.sourceRange as MarkdownSourceRange | null | undefined;
      if (range && touched.some(entry => this.rangeWithin(range, entry.sourceRange))) return true;
      const end = pos + node.nodeSize;
      return !range && end > currentFrom && pos < currentTo;
    });
    const current = candidates.filter(({ node }) => !serializedBlocks.has(node));

    if (!current.length) {
      if (candidates.some(({ node }) => serializedBlocks.has(node))) return null;
      return this.deleteTopLevelBlocks(sourceMap, blocks, first, last);
    }

    const serialized = current.map(({ node, pos }) => {
      const entry = touched.find(candidate => this.nodeHasSourceRange(node, candidate.sourceRange));
      const range = node.attrs.sourceRange as MarkdownSourceRange | null | undefined;
      return {
        text: this.serializeBlock(
          sourceMap,
          state,
          node,
          pos,
          mapPosition,
          unmapPosition,
          allDirtyRanges,
          range && !entry ? '' : undefined,
          this.eolAt(sourceMap.source, first.sourceRange.from, sourceMap.eol),
        ),
        entry,
        node,
      };
    });
    current.forEach(({ node }) => serializedBlocks.add(node));
    let text = '';
    for (const [index, item] of serialized.entries()) {
      if (index > 0) {
        const previous = serialized[index - 1];
        const gap = previous.entry && item.entry && previous.entry.sourceRange.to <= item.entry.sourceRange.from
          ? sourceMap.source.slice(previous.entry.sourceRange.to, item.entry.sourceRange.from)
          : '';
        text += gap || this.separatorRemainder(
          previous.node.type.name,
          item.node.type.name,
          this.eolAt(sourceMap.source, first.sourceRange.from, sourceMap.eol),
          previous.text,
        );
      }
      text += item.text;
    }

    return {
      from: this.lineStart(sourceMap.source, first.sourceRange.from),
      to: last.sourceRange.to,
      text,
      pmFrom: currentFrom,
      pmTo: currentTo,
      structural: true,
    };
  }

  private insertTopLevelBlocks(
    sourceMap: MarkdownSourceMap,
    state: EditorState,
    dirtyRange: DirtyRange,
    currentFrom: number,
    currentTo: number,
    unmapPosition: (position: number, association: number) => number,
    dirtyRanges: DirtyRange[],
    serializedBlocks: Set<ProseMirrorNode>,
  ): SourcePatch | null {
    const inserted = this.positionedTopLevelNodes(state).filter(({ node, pos }) => {
      const end = pos + node.nodeSize;
      return !serializedBlocks.has(node) && node.attrs.sourceRange == null && end > currentFrom && pos < currentTo;
    });
    if (!inserted.length) return null;

    const blocks = [...sourceMap.topLevelBlocks()];
    const previous = blocks.filter(entry => entry.pmTo <= dirtyRange.from).at(-1);
    const next = blocks.find(entry => entry.pmFrom >= dirtyRange.from);
    const anchor = next?.sourceRange.from ?? previous?.sourceRange.to ?? 0;
    const eol = this.eolAt(sourceMap.source, anchor, sourceMap.eol);
    const renderedBlocks = inserted.map(({ node, pos }) => this.serializeBlock(sourceMap, state, node, pos, (position) => position, unmapPosition, dirtyRanges, undefined, eol));
    let rendered = '';
    for (const [index, block] of renderedBlocks.entries()) {
      if (index > 0) rendered += this.separatorRemainder(inserted[index - 1].node.type.name, inserted[index].node.type.name, eol, rendered);
      rendered += block;
    }
    const prefix = previous
      ? next
        ? this.separatorRemainder(previous.nodeType, inserted[0].node.type.name, eol, sourceMap.source.slice(previous.sourceRange.from, next.sourceRange.from))
        : this.separatorRemainder(previous.nodeType, inserted[0].node.type.name, eol, sourceMap.source.slice(previous.sourceRange.from, previous.sourceRange.to))
      : '';
    const suffix = next
      ? this.separatorRemainder(inserted.at(-1)!.node.type.name, next.nodeType, eol, renderedBlocks.at(-1)!)
      : '';
    const text = `${ prefix }${ rendered }${ suffix }`;
    inserted.forEach(({ node }) => serializedBlocks.add(node));
    return { from: anchor, to: anchor, text, pmFrom: currentFrom, pmTo: currentTo, structural: true };
  }

  private isCodeBlockRange(state: EditorState, from: number, to: number): boolean {
    try {
      const start = state.doc.resolve(Math.min(from, state.doc.content.size));
      const end = state.doc.resolve(Math.min(to, state.doc.content.size));
      return start.parent === end.parent
        && (start.parent.type.spec.code === true || start.parent.type.name === 'codeBlock');
    } catch {
      return false;
    }
  }

  private topLevelStructureChanged(
    sourceMap: MarkdownSourceMap,
    state: EditorState,
    sourceRange: MarkdownSourceRange,
    currentPosition: number,
  ): boolean {
    const sourceBlock = sourceMap.topLevelBlocks().find(entry => this.rangeWithin(sourceRange, entry.sourceRange));
    if (!sourceBlock) return false;

    let currentBlock: ProseMirrorNode | undefined;
    let currentBlockPosition: number | undefined;
    state.doc.forEach((node, position) => {
      if (currentBlock || node.attrs.trailingPlaceholder === true) return;
      if (currentPosition >= position && currentPosition < position + node.nodeSize) {
        currentBlock = node;
        currentBlockPosition = position;
      }
    });
    if (!currentBlock || currentBlockPosition === undefined) return false;

    const currentRange = currentBlock.attrs.sourceRange as MarkdownSourceRange | null | undefined;
    // External sync can shift source-map offsets without rewriting untouched node attrs.
    const unchangedBlockShiftedByExternalEdit = currentRange
      && currentBlockPosition === sourceBlock.pmFrom
      && currentRange.to - currentRange.from === sourceBlock.sourceRange.to - sourceBlock.sourceRange.from;
    return !currentRange
      || (!unchangedBlockShiftedByExternalEdit
        && (currentRange.from !== sourceBlock.sourceRange.from || currentRange.to !== sourceBlock.sourceRange.to));
  }

  private rangeWithin(range: MarkdownSourceRange, outer: MarkdownSourceRange): boolean {
    return range.from >= outer.from && range.to <= outer.to;
  }

  private separatorRemainder(previousType: string, nextType: string, eol: string, previousText: string): string {
    const missing = this.requiredSeparatorLineBreaks(previousType, nextType) - this.trailingLineBreakCount(previousText);
    return eol.repeat(Math.max(0, missing));
  }

  private requiredSeparatorLineBreaks(previousType: string, nextType: string): number {
    const previousIsList = previousType === 'list' || previousType === 'bulletList' || previousType === 'orderedList';
    const previousIsDivider = previousType === 'thematicBreak' || previousType === 'horizontalRule';
    const previousNeedsBlankBeforeParagraph = previousIsList || previousType === 'blockquote' || previousIsDivider;
    return previousType === 'paragraph'
      || previousType === 'table'
      || nextType === 'table'
      || (nextType === 'paragraph' && previousNeedsBlankBeforeParagraph)
      ? 2
      : 1;
  }

  private trailingLineBreakCount(value: string): number {
    const trailing = /(?:\r\n|\r|\n)+$/.exec(value)?.[0] ?? '';
    return trailing.match(/\r\n|\r|\n/g)?.length ?? 0;
  }

  private deleteTopLevelBlocks(sourceMap: MarkdownSourceMap, blocks: MarkdownSourceEntry[], first: MarkdownSourceEntry, last: MarkdownSourceEntry): SourcePatch {
    const firstIndex = blocks.indexOf(first);
    const lastIndex = blocks.indexOf(last);
    const previous = blocks[firstIndex - 1];
    const next = blocks[lastIndex + 1];
    if (next) return { from: this.lineStart(sourceMap.source, first.sourceRange.from), to: next.sourceRange.from, text: '', structural: true };
    if (previous) {
      const finalEol = /(?:\r\n|\r|\n)$/.exec(sourceMap.source)?.[0] ?? '';
      return { from: previous.sourceRange.to, to: sourceMap.source.length, text: finalEol, structural: true };
    }
    return { from: 0, to: sourceMap.source.length, text: '', structural: true };
  }

  private serializeBlock(
    sourceMap: MarkdownSourceMap,
    state: EditorState,
    node: ProseMirrorNode,
    pos: number,
    mapPosition: (position: number, association: number) => number,
    unmapPosition: (position: number, association: number) => number,
    dirtyRanges: DirtyRange[],
    leadingPrefix?: string,
    eolOverride?: string,
  ): string {
    const range = node.attrs.sourceRange as MarkdownSourceRange | null | undefined;
    const original = range ? this.findBlockEntry(sourceMap, range) : undefined;
    if (range && original && !this.isDirty(original.pmFrom, original.pmTo, dirtyRanges)) {
      const raw = sourceMap.source.slice(this.lineStart(sourceMap.source, range.from), range.to);
      return leadingPrefix ? this.prefixLines(raw, leadingPrefix, this.eolAt(sourceMap.source, range.from, sourceMap.eol)) : raw;
    }

    const eol = eolOverride ?? this.eolAt(sourceMap.source, range?.from ?? 0, sourceMap.eol);
    const prefix = leadingPrefix ?? (range ? sourceMap.linePrefix(range.from) : '');
    const contentFrom = pos + 1;
    const contentTo = pos + node.nodeSize - 1;
    switch (node.type.name) {
      case 'paragraph':
        return `${ prefix }${ this.serializeInlineRange(sourceMap, state, contentFrom, contentTo, range?.from ?? 0, range?.to ?? sourceMap.source.length, unmapPosition, sourceMap.linePrefix(range?.from ?? 0), false, Boolean(range)) }`;
      case 'heading': {
        const value = this.serializeInlineRange(sourceMap, state, contentFrom, contentTo, range?.from ?? 0, range?.to ?? sourceMap.source.length, unmapPosition, sourceMap.linePrefix(range?.from ?? 0), false, Boolean(range));
        if (node.attrs.style === 'setext') {
          const marker = String(node.attrs.setextMarker ?? '=');
          return `${ prefix }${ value }${ eol }${ prefix }${ marker.repeat(Math.max(1, value.length)) }`;
        }
        const marker = String(node.attrs.marker ?? '#');
        return `${ prefix }${ marker } ${ value }`;
      }
      case 'blockquote':
        return this.serializeBlockquote(sourceMap, state, node, pos, mapPosition, unmapPosition, dirtyRanges, prefix, eol);
      case 'bulletList':
      case 'orderedList':
        return this.serializeList(sourceMap, state, node, pos, mapPosition, unmapPosition, dirtyRanges, prefix, eol);
      case 'table':
        return this.serializeTable(sourceMap, state, node, pos, mapPosition, unmapPosition, dirtyRanges, eol);
      case 'codeBlock': {
        const value = node.textContent;
        if (node.attrs.fenced) {
          const fence = String(node.attrs.fenceChar ?? '`').repeat(Math.max(3, Number(node.attrs.fenceLength ?? 3)));
          const info = String(node.attrs.fenceInfo ?? '');
          return `${ prefix }${ fence }${ info ? ` ${ info }` : '' }${ eol }${ value }${ value.endsWith(eol) || !value ? '' : eol }${ prefix }${ fence }`;
        }
        const indent = String(node.attrs.indent ?? '    ');
        return `${ prefix }${ value.split(/\r\n|\r|\n/).map(line => `${ indent }${ line }`).join(eol) }`;
      }
      case 'horizontalRule':
        return `${ prefix }${ String(node.attrs.marker ?? '---') }`;
      case 'frontMatter':
      case 'mathBlock':
      case 'footnoteDef':
      case 'htmlBlock':
        return String(node.attrs.raw ?? '');
      default:
        return String(node.attrs.raw ?? node.textContent);
    }
  }

  private serializeBlockquote(
    sourceMap: MarkdownSourceMap,
    state: EditorState,
    node: ProseMirrorNode,
    pos: number,
    mapPosition: (position: number, association: number) => number,
    unmapPosition: (position: number, association: number) => number,
    dirtyRanges: DirtyRange[],
    outerPrefix: string,
    eol: string,
  ): string {
    const marker = String(node.attrs.marker ?? '>');
    const childLines: Array<{ text: string; range?: MarkdownSourceRange; prefix: string }> = [];
    let childPos = pos + 1;
    node.forEach(child => {
      const range = child.attrs.sourceRange as MarkdownSourceRange | null | undefined;
      const childPrefix = range ? sourceMap.linePrefix(range.from) || `${ outerPrefix }${ marker } ` : `${ outerPrefix }${ marker } `;
      const childText = this.serializeBlock(sourceMap, state, child, childPos, mapPosition, unmapPosition, dirtyRanges, childPrefix, eol);
      childLines.push({ text: childText, range: range ?? undefined, prefix: childPrefix });
      childPos += child.nodeSize;
    });
    let output = '';
    for (const [index, child] of childLines.entries()) {
      if (index > 0) {
        const previous = childLines[index - 1];
        let gap = previous.range && child.range && previous.range.to <= child.range.from
          ? sourceMap.source.slice(previous.range.to, child.range.from)
          : eol;
        if (child.prefix && gap.endsWith(child.prefix)) gap = gap.slice(0, -child.prefix.length);
        output += gap || eol;
      }
      output += child.text;
    }
    return output;
  }

  private serializeList(
    sourceMap: MarkdownSourceMap,
    state: EditorState,
    list: ProseMirrorNode,
    pos: number,
    mapPosition: (position: number, association: number) => number,
    unmapPosition: (position: number, association: number) => number,
    dirtyRanges: DirtyRange[],
    prefix: string,
    eol: string,
  ): string {
    const looseSeparator = list.attrs.tight === false ? `${ eol }${ eol }` : eol;
    const items: Array<{ text: string; entry?: MarkdownSourceEntry }> = [];
    let itemPos = pos + 1;
    const lazyNumbering = list.type.name === 'orderedList' && this.usesLazyNumbering(sourceMap, list);
    const markerWidth = list.type.name === 'orderedList' ? this.orderedMarkerWidth(sourceMap, list) : 0;
    list.forEach((item, _offset, index) => {
      const range = item.attrs.sourceRange as MarkdownSourceRange | null | undefined;
      const entry = range ? sourceMap.entriesOfType('listItem').find(candidate => candidate.sourceRange.from === range.from && candidate.sourceRange.to === range.to) : undefined;
      const marker = list.type.name === 'orderedList'
        ? `${ String(Number(list.attrs.order ?? 1) + index).padStart(markerWidth, '0') }${ String(list.attrs.delimiter ?? '.') }`
        : String(list.attrs.marker ?? '-');
      if (range && entry && !this.isDirty(entry.pmFrom, entry.pmTo, dirtyRanges)) {
        const original = sourceMap.source.slice(range.from, range.to);
        const text = list.type.name === 'orderedList' && !lazyNumbering ? this.renumberOrderedItem(original, marker) : original;
        items.push({ text, entry });
      } else {
        items.push({ text: this.serializeListItem(sourceMap, state, item, itemPos, marker, prefix, mapPosition, unmapPosition, dirtyRanges, eol), entry });
      }
      itemPos += item.nodeSize;
    });

    let output = '';
    for (const [index, item] of items.entries()) {
      if (index > 0) {
        const previous = items[index - 1];
        if (previous.entry && item.entry && this.areAdjacentListItems(sourceMap, previous.entry, item.entry)) {
          let gap = sourceMap.source.slice(previous.entry.sourceRange.to, item.entry.sourceRange.from);
          if (prefix && gap.endsWith(prefix)) gap = gap.slice(0, -prefix.length);
          output += gap || looseSeparator;
        } else {
          output += this.eolAt(sourceMap.source, item.entry?.sourceRange.from ?? (list.attrs.sourceRange as MarkdownSourceRange | null)?.to ?? 0, eol);
          if (list.attrs.tight === false) output += eol;
        }
      }
      output += this.prefixLines(item.text, prefix, eol);
    }
    return output;
  }

  private renumberOrderedItem(source: string, marker: string): string {
    const current = /^([ \t]*)(\d+)[.)](?=[ \t])/.exec(source);
    if (!current || Number(current[2]) === Number.parseInt(marker, 10)) return source;
    return `${ current[1] }${ marker }${ source.slice(current[0].length) }`;
  }

  private usesLazyNumbering(sourceMap: MarkdownSourceMap, list: ProseMirrorNode): boolean {
    const numbers: number[] = [];
    list.forEach((item) => {
      const range = item.attrs.sourceRange as MarkdownSourceRange | null | undefined;
      const match = range ? /^[ \t]*(\d+)[.)]/.exec(sourceMap.source.slice(range.from, range.to)) : null;
      if (match) numbers.push(Number(match[1]));
    });
    return numbers.length > 1 && numbers.every(value => value === numbers[0]);
  }

  private orderedMarkerWidth(sourceMap: MarkdownSourceMap, list: ProseMirrorNode): number {
    let width = 0;
    list.forEach(item => {
      const range = item.attrs.sourceRange as MarkdownSourceRange | null | undefined;
      if (!range) return;
      const marker = /^[ \t]*(\d+)[.)]/.exec(sourceMap.source.slice(range.from, range.to));
      if (marker) width = Math.max(width, marker[1].length);
    });
    return width;
  }

  private serializeListItem(
    sourceMap: MarkdownSourceMap,
    state: EditorState,
    item: ProseMirrorNode,
    pos: number,
    marker: string,
    prefix: string,
    mapPosition: (position: number, association: number) => number,
    unmapPosition: (position: number, association: number) => number,
    dirtyRanges: DirtyRange[],
    eolOverride: string,
  ): string {
    const eol = eolOverride;
    const checkbox = typeof item.attrs.checked === 'boolean' ? `[${ item.attrs.checked ? 'x' : ' ' }] ` : '';
    const continuation = `${ prefix }${ ' '.repeat(marker.length + checkbox.length + 1) }`;
    const blocks: string[] = [];
    let blockPos = pos + 1;
    item.forEach((block, index) => {
      if (index === 0 && block.type.name === 'paragraph') {
        blocks.push(`${ marker } ${ checkbox }${ this.serializeInlineRange(sourceMap, state, blockPos + 1, blockPos + block.nodeSize - 1, (block.attrs.sourceRange as MarkdownSourceRange | null)?.from ?? 0, (block.attrs.sourceRange as MarkdownSourceRange | null)?.to ?? sourceMap.source.length, unmapPosition, continuation, false, Boolean(block.attrs.sourceRange)) }`);
      } else {
        blocks.push(this.serializeBlock(sourceMap, state, block, blockPos, mapPosition, unmapPosition, dirtyRanges, continuation, eol));
      }
      blockPos += block.nodeSize;
    });
    return blocks.join(eol);
  }

  private serializeTable(
    sourceMap: MarkdownSourceMap,
    state: EditorState,
    table: ProseMirrorNode,
    pos: number,
    mapPosition: (position: number, association: number) => number,
    unmapPosition: (position: number, association: number) => number,
    dirtyRanges: DirtyRange[],
    eolOverride?: string,
  ): string {
    const tableRange = table.attrs.sourceRange as MarkdownSourceRange | null | undefined;
    const eol = eolOverride ?? this.eolAt(sourceMap.source, tableRange?.from ?? 0, sourceMap.eol);
    const prefix = tableRange ? sourceMap.linePrefix(tableRange.from) : '';
    const rowEntries = tableRange ? sourceMap.entriesOfType('tableRow') : [];
    const rows: Array<{ text: string; entry?: MarkdownSourceEntry }> = [];
    let rowPos = pos + 1;
    table.forEach((row) => {
      const entry = rowEntries.find(candidate => mapPosition(candidate.pmFrom, 1) === rowPos);
      if (entry && !this.isDirty(entry.pmFrom, entry.pmTo, dirtyRanges)) {
        rows.push({ text: this.prefixLines(sourceMap.source.slice(entry.sourceRange.from, entry.sourceRange.to), prefix, eol), entry });
      } else {
        rows.push({ text: this.prefixLines(this.serializeTableRow(sourceMap, state, row, rowPos, entry, rowEntries, unmapPosition, tableRange ?? undefined), prefix, eol), entry });
      }
      rowPos += row.nodeSize;
    });
    if (!rows.length) return '';
    const originalHeader = rowEntries.find(entry => entry.metadata?.row === 0);
    const firstBody = rowEntries.find(entry => entry.metadata?.row === 1);
    const delimiterGap = originalHeader
      ? sourceMap.source.slice(originalHeader.sourceRange.to, firstBody?.sourceRange.from ?? tableRange?.to ?? originalHeader.sourceRange.to)
      : '';
    const delimiterParts = this.tableDelimiterParts(delimiterGap, eol);
    const columnCount = table.firstChild?.childCount ?? 1;
    const align = table.attrs.align as Array<string | null> | undefined;
    const delimiter = this.prefixLines(
      delimiterParts.delimiter && this.delimiterMatchesAlign(delimiterParts.delimiter, columnCount, align)
        ? delimiterParts.delimiter
        : this.defaultTableDelimiter(columnCount, align),
      prefix,
      eol,
    );
    const bodyRows = rows.slice(1);
    let output = `${ rows[0].text }${ delimiterParts.before }${ delimiter }`;
    if (bodyRows.length) {
      output += `${ delimiterParts.after || eol }${ bodyRows[0].text }`;
      for (let index = 1; index < bodyRows.length; index += 1) {
        const previous = bodyRows[index - 1];
        const current = bodyRows[index];
        const adjacent = previous.entry && current.entry
          && Number(previous.entry.metadata?.row) + 1 === Number(current.entry.metadata?.row);
        const separator = adjacent
          ? sourceMap.source.slice(previous.entry!.sourceRange.to, current.entry!.sourceRange.from)
          : this.eolAt(sourceMap.source, current.entry?.sourceRange.from ?? tableRange?.from ?? 0, eol);
        output += `${ separator || eol }${ current.text }`;
      }
    }
    return output;
  }

  private serializeTableRow(
    sourceMap: MarkdownSourceMap,
    state: EditorState,
    row: ProseMirrorNode,
    rowPos: number,
    entry: MarkdownSourceEntry | undefined,
    rowEntries: MarkdownSourceEntry[],
    unmapPosition: (position: number, association: number) => number,
    tableRange?: MarkdownSourceRange,
  ): string {
    const cells: Array<{ node: ProseMirrorNode; pos: number }> = [];
    let cellPos = rowPos + 1;
    row.forEach(cell => {
      cells.push({ node: cell, pos: cellPos });
      cellPos += cell.nodeSize;
    });
    const sample = rowEntries.find(candidate => candidate.metadata?.row === 0) ?? rowEntries[0];
    const sampleCellEntries = sample ? sourceMap.entries().filter(candidate => candidate.kind === 'tableCell' && candidate.metadata?.row === sample.metadata?.row) : [];
    const sampleRaw = sample ? sourceMap.source.slice(sample.sourceRange.from, sample.sourceRange.to) : '';
    const sampleLeading = /^\s*\|/.test(sampleRaw);
    const sampleTrailing = /\|\s*$/.test(sampleRaw);
    const leading = entry ? (cells[0]?.node.attrs.leadingPipe as boolean | undefined) ?? sampleLeading : sample ? sampleLeading : true;
    const trailing = entry ? (cells.at(-1)?.node.attrs.trailingPipe as boolean | undefined) ?? sampleTrailing : sample ? sampleTrailing : true;
    const rendered: string[] = [];
    for (const [index, cell] of cells.entries()) {
      const sourceCell = entry && sourceMap.entries().find(candidate => candidate.kind === 'tableCell'
        && candidate.metadata?.row === entry.metadata?.row
        && candidate.pmFrom <= unmapPosition(cell.pos + 1, -1)
        && candidate.pmTo >= unmapPosition(cell.pos + cell.node.nodeSize - 1, 1));
      const sampleCell = sampleCellEntries.find(candidate => candidate.metadata?.column === index);
      const attrs = cell.node.attrs;
      const paddingLeft = String(attrs.paddingLeft || sampleCell?.metadata?.paddingLeft || ' ');
      const paddingRight = String(attrs.paddingRight || sampleCell?.metadata?.paddingRight || ' ');
      const content = this.serializeInlineRange(
        sourceMap,
        state,
        cell.pos + 1,
        cell.pos + cell.node.nodeSize - 1,
        sourceCell?.sourceRange.from ?? tableRange?.from ?? 0,
        sourceCell?.sourceRange.to ?? tableRange?.to ?? sourceMap.source.length,
        unmapPosition,
        '',
        true,
        Boolean(sourceCell),
      );
      rendered.push(`${ paddingLeft }${ content }${ paddingRight }`);
    }
    return `${ leading ? '|' : '' }${ rendered.join('|') }${ trailing ? '|' : '' }`;
  }

  private defaultTableDelimiter(columnCount: number, align: Array<string | null> = []): string {
    const cells = Array.from({ length: Math.max(1, columnCount) }, (_, index) => {
      const alignment = align[index];
      return alignment === 'left' ? ':---' : alignment === 'right' ? '---:' : alignment === 'center' ? ':---:' : '---';
    });
    return `| ${ cells.join(' | ') } |`;
  }

  private delimiterMatchesAlign(delimiterLine: string, columnCount: number, align: Array<string | null> = []): boolean {
    const trimmed = delimiterLine.trim().replace(/^\|/, '').replace(/\|$/, '');
    if (!trimmed) return false;
    const segments = trimmed.split('|').map(segment => segment.trim());
    if (segments.length !== columnCount) return false;
    return segments.every((segment, index) => {
      const parsed = segment.startsWith(':') && segment.endsWith(':')
        ? 'center'
        : segment.startsWith(':')
          ? 'left'
          : segment.endsWith(':')
            ? 'right'
            : null;
      return parsed === (align[index] ?? null);
    });
  }

  private tableDelimiterParts(gap: string, fallback: string): { before: string; delimiter: string; after: string } {
    const firstEnding = /\r\n|\r|\n/.exec(gap);
    if (!firstEnding || firstEnding.index === undefined) return { before: fallback, delimiter: gap, after: fallback };
    const rest = gap.slice(firstEnding.index + firstEnding[0].length);
    const secondEnding = /\r\n|\r|\n/.exec(rest);
    if (!secondEnding || secondEnding.index === undefined) return { before: firstEnding[0], delimiter: rest, after: '' };
    return {
      before: firstEnding[0],
      delimiter: rest.slice(0, secondEnding.index),
      after: secondEnding[0],
    };
  }

  private serializeInlineRange(
    sourceMap: MarkdownSourceMap,
    state: EditorState,
    from: number,
    to: number,
    sourceFrom: number,
    sourceTo: number,
    unmapPosition: (position: number, association: number) => number,
    continuationPrefix = '',
    tableCell = false,
    preserveMappedSource = true,
  ): string {
    if (to <= from) return '';
    const eol = this.eolAt(sourceMap.source, sourceFrom, sourceMap.eol);
    const segments: Array<{ text: string; marks: ProseMirrorNode['marks'] }> = [];
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (!node.isInline) return;
      if (node.isText) {
        const localFrom = Math.max(0, from - pos);
        const localTo = Math.min(node.nodeSize, to - pos);
        if (localTo <= localFrom) return;
        const value = node.text?.slice(localFrom, localTo) ?? '';
        const originalFrom = unmapPosition(pos + localFrom, -1);
        const originalTo = unmapPosition(pos + localTo, 1);
        const mapped = sourceMap.sourceRangeForPm(originalFrom, originalTo);
        const originalValue = mapped?.entry.value?.slice(originalFrom - mapped.entry.pmFrom, originalTo - mapped.entry.pmFrom);
        const raw = preserveMappedSource && mapped && originalValue === value
          ? sourceMap.source.slice(mapped.sourceRange.from, mapped.sourceRange.to)
          : sourceMap.escapeText(value, tableCell, continuationPrefix, eol);
        segments.push({ text: raw, marks: node.marks });
        return;
      }
      const atomRange = node.attrs.sourceRange as MarkdownSourceRange | null | undefined;
      const atomText = atomRange
        ? sourceMap.source.slice(atomRange.from, atomRange.to)
        : this.serializeInlineAtom(node, eol, tableCell);
      segments.push({ text: atomText, marks: node.marks });
    });

    const compact: Array<{ text: string; marks: ProseMirrorNode['marks'] }> = [];
    for (const segment of segments) {
      const last = compact.at(-1);
      if (last && this.sameMarks(last.marks, segment.marks)) last.text += segment.text;
      else compact.push({ text: segment.text, marks: segment.marks });
    }

    let output = '';
    let openMarks: ProseMirrorNode['marks'] = [];
    for (const segment of compact) {
      const marks = segment.marks.filter(mark => {
        const markRange = mark.attrs.sourceRange as MarkdownSourceRange | null | undefined;
        return !markRange || (markRange.from >= sourceFrom && markRange.to <= sourceTo);
      });
      let shared = 0;
      while (shared < openMarks.length && shared < marks.length && openMarks[shared].eq(marks[shared])) shared += 1;
      for (let index = openMarks.length - 1; index >= shared; index--) output += this.closeInlineMark(openMarks[index]);
      for (let index = shared; index < marks.length; index++) output += this.openInlineMark(marks[index]);
      output += segment.text;
      openMarks = marks;
    }
    for (let index = openMarks.length - 1; index >= 0; index--) output += this.closeInlineMark(openMarks[index]);
    return output;
  }

  private openInlineMark(mark: ProseMirrorNode['marks'][number]): string {
    if (mark.type.name === 'link') return '[';
    return String(mark.attrs.delimiter ?? (mark.type.name === 'strong' ? '**' : mark.type.name === 'em' ? '*' : mark.type.name === 'strike' ? '~~' : '`'));
  }

  private closeInlineMark(mark: ProseMirrorNode['marks'][number]): string {
    if (mark.type.name === 'link') {
      const title = mark.attrs.title ? ` "${ String(mark.attrs.title).replace(/"/g, '\\"') }"` : '';
      return `](${ String(mark.attrs.href ?? '') }${ title })`;
    }
    return String(mark.attrs.delimiter ?? (mark.type.name === 'strong' ? '**' : mark.type.name === 'em' ? '*' : mark.type.name === 'strike' ? '~~' : '`'));
  }

  private serializeInlineAtom(node: ProseMirrorNode, eol: string, tableCell = false): string {
    switch (node.type.name) {
      case 'hardBreak':
        // A GFM table row is one line, so a break inside a cell is written as <br>.
        if (tableCell || node.attrs.style === 'html') return '<br>';
        return node.attrs.style === 'backslash' ? `\\${ eol }` : `  ${ eol }`;
      case 'image': {
        const title = node.attrs.title ? ` "${ String(node.attrs.title).replace(/"/g, '\\"') }"` : '';
        return `![${ String(node.attrs.alt ?? '') }](${ String(node.attrs.src ?? '') }${ title })`;
      }
      default:
        return String(node.attrs.raw ?? '');
    }
  }

  private rangeHasMark(state: EditorState, from: number, to: number, type: string, sourceRange: MarkdownSourceRange): boolean {
    let found = false;
    if (to <= from) return false;
    state.doc.nodesBetween(from, to, node => {
      if (node.isText && node.marks.some(mark => mark.type.name === type
        && (mark.attrs.sourceRange as MarkdownSourceRange | null)?.from === sourceRange.from
        && (mark.attrs.sourceRange as MarkdownSourceRange | null)?.to === sourceRange.to)) found = true;
    });
    return found;
  }

  private isInlineRange(state: EditorState, from: number, to: number): boolean {
    try {
      const start = state.doc.resolve(from);
      const end = state.doc.resolve(to);
      return start.parent === end.parent && start.parent.inlineContent;
    } catch {
      return false;
    }
  }

  private positionedTopLevelNodes(state: EditorState): PositionedNode[] {
    const nodes: PositionedNode[] = [];
    state.doc.forEach((node, pos) => {
      if (node.type.name === 'paragraph' && node.attrs.trailingPlaceholder === true && node.content.size === 0) return;
      nodes.push({ node, pos });
    });
    return nodes;
  }

  private nodeHasSourceRange(node: ProseMirrorNode, range: MarkdownSourceRange): boolean {
    const candidate = node.attrs.sourceRange as MarkdownSourceRange | null | undefined;
    return candidate?.from === range.from && candidate.to === range.to;
  }

  private findBlockEntry(sourceMap: MarkdownSourceMap, range: MarkdownSourceRange): MarkdownSourceEntry | undefined {
    return sourceMap.topLevelBlocks().find(entry => entry.sourceRange.from === range.from && entry.sourceRange.to === range.to);
  }

  private isDirty(from: number, to: number, ranges: DirtyRange[]): boolean {
    return ranges.some(range => range.from < range.to
      ? range.from < to && range.to > from
      : range.from > from && range.from < to);
  }

  private mergeDirtyRanges(ranges: DirtyRange[]): DirtyRange[] {
    const ordered = ranges.map(range => ({ from: Math.min(range.from, range.to), to: Math.max(range.from, range.to) }))
      .sort((left, right) => left.from - right.from || left.to - right.to);
    const merged: DirtyRange[] = [];
    for (const range of ordered) {
      const previous = merged.at(-1);
      if (previous && range.from <= previous.to + 1) {
        previous.to = Math.max(previous.to, range.to);
      } else {
        merged.push({ ...range });
      }
    }
    return merged;
  }

  private checkboxPatches(sourceMap: MarkdownSourceMap, state: EditorState): SourcePatch[] {
    const patches: SourcePatch[] = [];
    const checkedByRange = new Map<string, boolean | null>();
    state.doc.descendants(node => {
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

  private sameMarks(left: ProseMirrorNode['marks'], right: ProseMirrorNode['marks']): boolean {
    if (left.length !== right.length) return false;
    return left.every((mark, index) => {
      const other = right[index];
      const leftRange = mark.attrs.sourceRange as MarkdownSourceRange | null | undefined;
      const rightRange = other?.attrs.sourceRange as MarkdownSourceRange | null | undefined;
      return mark.type.name === other?.type.name
        && String(mark.attrs.delimiter ?? '') === String(other?.attrs.delimiter ?? '')
        && leftRange?.from === rightRange?.from
        && leftRange?.to === rightRange?.to;
    });
  }

  private areAdjacentListItems(sourceMap: MarkdownSourceMap, previous: MarkdownSourceEntry, current: MarkdownSourceEntry): boolean {
    return !sourceMap.entriesOfType('listItem').some(entry => entry !== previous && entry !== current
      && entry.sourceRange.from >= previous.sourceRange.to
      && entry.sourceRange.to <= current.sourceRange.from);
  }

  private prefixLines(value: string, prefix: string, eol = '\n'): string {
    if (!prefix) return value;
    let output = '';
    let cursor = 0;
    while (cursor < value.length) {
      let end = cursor;
      while (end < value.length && value[end] !== '\r' && value[end] !== '\n') end += 1;
      const line = value.slice(cursor, end);
      output += line.startsWith(prefix) ? line : `${ prefix }${ line }`;
      if (end >= value.length) break;
      const ending = value.startsWith('\r\n', end) ? '\r\n' : value[end] || eol;
      output += ending;
      cursor = end + ending.length;
    }
    return output;
  }

  private lineStart(source: string, offset: number): number {
    if (offset <= 0) return 0;
    const lf = source.lastIndexOf('\n', offset - 1);
    const cr = source.lastIndexOf('\r', offset - 1);
    return Math.max(lf, cr) + 1;
  }

  private eolAt(source: string, offset: number, fallback: string): string {
    const before = source.slice(0, Math.max(0, offset)).match(/\r\n|\r|\n/g);
    if (before?.length) return before.at(-1)!;
    return /\r\n|\r|\n/.exec(source.slice(Math.max(0, offset)))?.[0] ?? fallback;
  }

  private overlaps(left: SourcePatch, right: SourcePatch): boolean {
    return left.from < right.to && right.from < left.to;
  }

  private deduplicate(patches: SourcePatch[]): SourcePatch[] {
    const byRange = new Map<string, SourcePatch>();
    for (const patch of patches) {
      const key = `${ patch.from }:${ patch.to }`;
      const current = byRange.get(key);
      if (!current || (patch.structural && !current.structural)) byRange.set(key, patch);
    }
    return [...byRange.values()].sort((left, right) => right.from - left.from || right.to - left.to);
  }

  private applyPatches(source: string, patches: SourcePatch[]): string {
    let output = source;
    for (const patch of patches) output = `${ output.slice(0, patch.from) }${ patch.text }${ output.slice(patch.to) }`;
    return output;
  }
}

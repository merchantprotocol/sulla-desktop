// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Fragment, type Node as ProseMirrorNode } from 'prosemirror-model';
import { EditorState, type Transaction } from 'prosemirror-state';

import { MarkdownSchema } from './MarkdownSchema';
import { RichDocumentEngine } from './RichDocumentEngine';
import type { MarkdownSourceKind } from './MarkdownSourceMap';

export interface MarkdownEditTarget {
  block?: string;
  word?: string;
  from?: number;
  to?: number;
}

/** Small public command surface for the round-trip harness and editor smoke checks. */
export class RoundTripFacade {
  private readonly engine: RichDocumentEngine;
  private state: EditorState | null = null;

  constructor(engine = new RichDocumentEngine()) {
    this.engine = engine;
  }

  load(source: string, kind: MarkdownSourceKind = 'markdown'): this {
    const loaded = this.engine.load(source, kind);
    this.state = EditorState.create({ doc: loaded.doc, plugins: [this.engine.dirtyTrackingPlugin()] });
    return this;
  }

  replaceWord(target: MarkdownEditTarget | string, replacement: string): this {
    const state = this.currentState();
    const range = this.targetRange(target);
    const transaction = state.tr.insertText(replacement, range.from, range.to);
    this.state = state.apply(transaction);
    this.markTransactionDirty(transaction, range.from, range.to);
    return this;
  }

  toggleBold(target: MarkdownEditTarget | string): this {
    const state = this.currentState();
    const range = this.targetRange(target);
    const mark = MarkdownSchema.marks.strong.create({ delimiter: '**' });
    const hasStrong = state.doc.rangeHasMark(range.from, range.to, MarkdownSchema.marks.strong);
    const transaction = hasStrong ? state.tr.removeMark(range.from, range.to, MarkdownSchema.marks.strong) : state.tr.addMark(range.from, range.to, mark);
    this.state = state.apply(transaction);
    this.markTransactionDirty(transaction, range.from, range.to);
    return this;
  }

  setTableCell(row: number, col: number, text: string, tableBlock?: string): this {
    const state = this.currentState();
    const sourceMap = this.engine.loadSourceMap;
    const entry = sourceMap.entries().find((candidate) => {
      if (candidate.kind !== 'tableCell' || candidate.metadata?.row !== row || candidate.metadata.column !== col) return false;
      if (!tableBlock) return true;
      const tableRange = candidate.metadata.tableRange as { from: number; to: number } | undefined;
      return tableRange !== undefined && sourceMap.source.slice(tableRange.from, tableRange.to) === tableBlock;
    });
    if (!entry) throw new Error(`Table cell ${ row },${ col } does not exist`);
    const content = text ? Fragment.from(MarkdownSchema.text(text)) : Fragment.empty;
    const transaction = state.tr.replaceWith(entry.pmFrom, entry.pmTo, content);
    this.state = state.apply(transaction);
    this.markTransactionDirty(transaction, entry.pmFrom, entry.pmTo);
    return this;
  }

  toggleTaskItem(block: string): this {
    const state = this.currentState();
    const sourceMap = this.engine.loadSourceMap;
    const entry = sourceMap.entriesOfType('listItem').find(candidate => candidate.raw === block || candidate.raw.includes(block));
    if (!entry) throw new Error('Task list item was not found');
    const item = state.doc.nodeAt(entry.pmFrom);
    if (!item || item.type.name !== 'listItem' || typeof item.attrs.checked !== 'boolean') throw new Error('Target is not a task list item');
    const transaction = state.tr.setNodeMarkup(entry.pmFrom, undefined, { ...item.attrs, checked: !item.attrs.checked });
    this.state = state.apply(transaction);
    this.markTransactionDirty(transaction, entry.pmFrom, entry.pmTo);
    return this;
  }

  serialize(): string {
    return this.engine.serialize(this.currentState());
  }

  get doc(): ProseMirrorNode {
    return this.currentState().doc;
  }

  private currentState(): EditorState {
    if (!this.state) throw new Error('Load a document before editing or serializing');
    return this.state;
  }

  private markTransactionDirty(transaction: Transaction, from: number, to: number): void {
    this.engine.markDirty(transaction.mapping.map(from, -1), transaction.mapping.map(to, 1));
  }

  private targetRange(target: MarkdownEditTarget | string): { from: number; to: number } {
    if (typeof target !== 'string' && typeof target.from === 'number' && typeof target.to === 'number') {
      return { from: target.from, to: target.to };
    }
    const sourceMap = this.engine.loadSourceMap;
    const word = typeof target === 'string' ? target : target.word;
    if (!word) throw new Error('An edit target needs the original word or a ProseMirror range');
    const range = typeof target === 'string'
      ? sourceMap.textRangeForBlock(sourceMap.source, word)
      : sourceMap.textRangeForBlock(target.block ?? sourceMap.source, word);
    if (!range) throw new Error(`The source-backed text target was not found: ${ word }`);
    return { from: range.pmFrom, to: range.pmTo };
  }
}

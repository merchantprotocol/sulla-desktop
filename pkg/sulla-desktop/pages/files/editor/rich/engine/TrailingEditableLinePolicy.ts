// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Node as ProseMirrorNode, Schema } from 'prosemirror-model';
import { AllSelection, EditorState, Plugin, TextSelection, type Transaction } from 'prosemirror-state';

interface PositionedBlock {
  node: ProseMirrorNode;
  position: number;
}

/** Adds cursor targets after structural blocks without making them Markdown content. */
export class TrailingEditableLinePolicy {
  private readonly maintenanceMeta = 'sullaTrailingEditableLineMaintenance';

  constructor(private readonly schema: Schema) {}

  plugin(): Plugin {
    return new Plugin({
      appendTransaction: (transactions, _oldState, newState) => transactions.some(transaction => transaction.docChanged)
        ? this.maintenanceTransaction(newState)
        : null,
    });
  }

  ensure(state: EditorState): EditorState {
    const transaction = this.maintenanceTransaction(state);
    return transaction ? state.applyTransaction(transaction).state : state;
  }

  isMaintenanceTransaction(transaction: Transaction): boolean {
    return transaction.getMeta(this.maintenanceMeta) === true;
  }

  isEmptyPlaceholder(node: ProseMirrorNode): boolean {
    return node.type.name === 'paragraph' && node.attrs.trailingPlaceholder === true && node.content.size === 0;
  }

  private maintenanceTransaction(state: EditorState): Transaction | null {
    const paragraphType = this.schema.nodes.paragraph;
    if (!paragraphType) return null;

    const blocks: PositionedBlock[] = [];
    state.doc.forEach((node, position) => blocks.push({ node, position }));
    const insertions: Array<{ position: number; node: ProseMirrorNode }> = [];
    for (let index = 1; index < blocks.length; index += 1) {
      if (blocks[index - 1].node.type.name === 'table' && blocks[index].node.type.name === 'table') {
        insertions.push({ position: blocks[index].position, node: paragraphType.create({ trailingPlaceholder: true }) });
      }
    }

    const last = blocks.at(-1)?.node;
    if (!last || last.type.name !== 'paragraph') {
      insertions.push({ position: state.doc.content.size, node: paragraphType.create({ trailingPlaceholder: true }) });
    }
    if (!insertions.length) return null;

    const transaction = state.tr;
    insertions.sort((left, right) => right.position - left.position)
      .forEach(({ position, node }) => transaction.insert(position, node));
    transaction.setMeta(this.maintenanceMeta, true).setMeta('addToHistory', false);

    if (state.selection instanceof AllSelection) {
      const placeholder = this.firstPlaceholder(transaction.doc);
      if (placeholder !== undefined) transaction.setSelection(TextSelection.create(transaction.doc, placeholder + 1));
    }
    return transaction;
  }

  private firstPlaceholder(doc: ProseMirrorNode): number | undefined {
    let found: number | undefined;
    doc.forEach((node, position) => {
      if (found === undefined && this.isEmptyPlaceholder(node)) found = position;
    });
    return found;
  }
}

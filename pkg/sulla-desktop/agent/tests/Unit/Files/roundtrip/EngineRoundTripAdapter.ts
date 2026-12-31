// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BlockEdit, DocumentKind } from './RoundTripCorpus';
import { DocumentTextDecoder } from '@pkg/pages/files/editor/DocumentTextDecoder';
import { RoundTripFacade } from '@pkg/pages/files/editor/rich/engine/RoundTripFacade';

/**
 * The only seam between the round-trip specs and the editor engine.
 * `load` takes the file's bytes exactly as read from disk and `serialize` returns the bytes a save would write.
 */
export interface RoundTripAdapter<Doc> {
  load(bytes: Uint8Array, kind: DocumentKind): Promise<Doc>;
  /** Apply one edit the way the editor UI would, to the block whose original source is `edit.block`. */
  editBlock(doc: Doc, edit: BlockEdit): Promise<Doc>;
  serialize(doc: Doc): Promise<Uint8Array>;
}

/**
 * Routes fixture bytes through the same UTF-8 decoder and rich engine facade as Files' editor.
 */
export class EngineRoundTripAdapter implements RoundTripAdapter<RoundTripFacade> {
  static readonly wired: boolean = true;
  private readonly decoder = new DocumentTextDecoder();

  async load(bytes: Uint8Array, kind: DocumentKind): Promise<RoundTripFacade> {
    const decoded = this.decoder.decode(bytes);
    if (!decoded.validUtf8) throw new Error('Round-trip fixtures must contain valid UTF-8 bytes');
    return new RoundTripFacade().load(decoded.text, kind);
  }

  async editBlock(doc: RoundTripFacade, edit: BlockEdit): Promise<RoundTripFacade> {
    if (edit.type === 'replaceWord') return doc.replaceWord({ block: edit.block, word: edit.word }, edit.replacement);
    if (edit.type === 'toggleBold') return doc.toggleBold({ block: edit.block, word: edit.word });
    return doc.setTableCell(edit.row, edit.column, edit.text, edit.block);
  }

  async serialize(doc: RoundTripFacade): Promise<Uint8Array> {
    return new TextEncoder().encode(doc.serialize());
  }
}

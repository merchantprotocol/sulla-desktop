// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { RoundTripFacade } from '../../../../../pages/files/editor/rich/engine/RoundTripFacade';

import type { BlockEdit, DocumentKind } from './RoundTripCorpus';

/** The only seam between the round-trip specs and the editor's real engine path. */
export interface RoundTripAdapter<Doc> {
  load(bytes: Uint8Array, kind: DocumentKind): Promise<Doc>;
  /** Apply one edit the way the editor UI would, to the block whose original source is `edit.block`. */
  editBlock(doc: Doc, edit: BlockEdit): Promise<Doc>;
  /** Return the exact bytes the editor would write on save. */
  serialize(doc: Doc): Promise<Uint8Array>;
}

interface EngineRoundTripDocument {
  facade: RoundTripFacade;
  kind: DocumentKind;
  bom: boolean;
}

export class EngineRoundTripAdapter implements RoundTripAdapter<EngineRoundTripDocument> {
  static readonly wired = true;

  async load(bytes: Uint8Array, kind: DocumentKind): Promise<EngineRoundTripDocument> {
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const bom = decoded.startsWith('\uFEFF');
    const source = bom ? decoded.slice(1) : decoded;
    const facade = new RoundTripFacade().load(source, kind);
    return { facade, kind, bom };
  }

  async editBlock(doc: EngineRoundTripDocument, edit: BlockEdit): Promise<EngineRoundTripDocument> {
    switch (edit.type) {
      case 'replaceWord':
        doc.facade.replaceWord({ block: edit.block, word: edit.word }, edit.replacement);
        break;
      case 'toggleBold':
        doc.facade.toggleBold({ block: edit.block, word: edit.word });
        break;
      case 'setTableCell':
        doc.facade.setTableCell(edit.row, edit.column, edit.text, edit.block);
        break;
    }
    return doc;
  }

  async serialize(doc: EngineRoundTripDocument): Promise<Uint8Array> {
    const text = `${ doc.bom ? '\uFEFF' : '' }${ doc.facade.serialize() }`;
    return new TextEncoder().encode(text);
  }
}

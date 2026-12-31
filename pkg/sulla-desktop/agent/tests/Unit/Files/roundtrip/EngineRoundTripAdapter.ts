// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BlockEdit, DocumentKind } from './RoundTripCorpus';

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
 * TODO(Epic A engine): wire this to the real editor engine's load / edit / save path once it lands,
 * then set `wired` to true. Route through the same code the editor uses to read and save a file
 * (including its bytes-to-text decoding), never a test-only shortcut. The engine specs are skipped
 * until then, so A7/A8 are NOT yet proven.
 */
export class EngineRoundTripAdapter implements RoundTripAdapter<never> {
  static readonly wired: boolean = false;

  load(_bytes: Uint8Array, _kind: DocumentKind): Promise<never> {
    return Promise.reject(new Error('The editor engine is not wired to the round-trip specs yet'));
  }

  editBlock(_doc: never, _edit: BlockEdit): Promise<never> {
    return Promise.reject(new Error('The editor engine is not wired to the round-trip specs yet'));
  }

  serialize(_doc: never): Promise<Uint8Array> {
    return Promise.reject(new Error('The editor engine is not wired to the round-trip specs yet'));
  }
}

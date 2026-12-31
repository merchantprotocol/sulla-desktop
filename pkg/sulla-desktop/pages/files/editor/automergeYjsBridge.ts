// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as A from '@automerge/automerge';
import * as Y from 'yjs';
import { DocumentLineEndings, type DocumentLineEndingInfo } from './DocumentLineEndings';

export type TextDoc = { text:string };

/** Transactions applied from Automerge; never mirrored back into Automerge and never undoable. */
export const AUTOMERGE_ORIGIN = Symbol('automerge');
/** Programmatic local edits (slash menu, property edits) that should be undoable like typing. */
export const LOCAL_ORIGIN = Symbol('local-edit');

/**
 * Yjs is only the editor's view of the Automerge text: it is built from Automerge, local
 * Y.Text edits are replayed into Automerge as splices, and Automerge patches are replayed into
 * Y.Text. Nothing Yjs-specific is ever synced or persisted, so Automerge is the only history.
 */
export class AutomergeYjsBridge {
  readonly ydoc = new Y.Doc();
  readonly ytext = this.ydoc.getText('text');
  readonly undoManager:Y.UndoManager;
  private current:A.Doc<TextDoc>;
  private readonly lineEndings = new DocumentLineEndings();
  private readonly lineEndingInfo:DocumentLineEndingInfo;
  private editingBlocked=false;

  constructor(doc:A.Doc<TextDoc>, private readonly onLocalChange:() => void = () => {}) {
    this.current = doc;
    this.lineEndingInfo = this.lineEndings.inspect(doc.text ?? '');
    this.ydoc.transact(() => this.ytext.insert(0, this.lineEndings.toEditor(doc.text ?? '', this.lineEndingInfo)), AUTOMERGE_ORIGIN);
    this.undoManager = new Y.UndoManager(this.ytext, { trackedOrigins: new Set([LOCAL_ORIGIN]) });
    this.ytext.observe((event, transaction) => {
      if (transaction.origin === AUTOMERGE_ORIGIN) return;
      if (this.editingBlocked) {
        // Binding callbacks may still run before the view applies its read-only prop.
        this.updateEditorText(this.lineEndings.toEditor(this.current.text??'', this.lineEndingInfo),AUTOMERGE_ORIGIN);
        return;
      }
      let index = 0;
      const before = this.ytext.toString();
      let edited = '';
      for (const op of event.delta) {
        if (op.retain) { edited += before.slice(index, index + op.retain); index += op.retain }
        else if (typeof op.insert === 'string') edited += op.insert;
        else if (op.delete) index += op.delete;
      }
      edited += before.slice(index);
      const sourceText = this.lineEndings.toSource(edited, this.lineEndingInfo);
      const next = A.change(this.current, draft => {
        if (typeof draft.text !== 'string') draft.text = '';
        A.updateText(draft, ['text'], sourceText);
      });
      if (next === this.current) return;
      this.current = next;
      this.reconcile();
      this.onLocalChange();
    });
  }

  get doc():A.Doc<TextDoc> { return this.current }
  get text():string { return this.lineEndings.toSource(this.ytext.toString(), this.lineEndingInfo) }

  /** Applies a remote Automerge update (for example receiveSyncMessage) and replays its patches into Y.Text. */
  receive(apply:(doc:A.Doc<TextDoc>) => A.Doc<TextDoc>):boolean {
    const before = A.getHeads(this.current);
    const next = apply(this.current);
    const after = A.getHeads(next);
    this.current = next;
    if (before.join(',') === after.join(',')) return false;
    this.updateEditorText(this.lineEndings.toEditor(typeof next.text === 'string' ? next.text : '', this.lineEndingInfo), AUTOMERGE_ORIGIN);
    this.reconcile();
    return true;
  }

  blockEditing(blocked:boolean):void {
    this.editingBlocked=blocked;
    if (!blocked) this.undoManager.clear();
  }

  /** Detach an unrelated CRDT while keeping the editor's binding instance. */
  reset(doc:A.Doc<TextDoc>):void {
    this.current=doc;
    this.updateEditorText(this.lineEndings.toEditor(doc.text??'', this.lineEndingInfo),AUTOMERGE_ORIGIN);
    this.undoManager.clear();
  }

  /** Replaces the text through Yjs with a minimal edit, so it is undoable and synced like typing. */
  setText(value:string):void {
    this.updateEditorText(this.lineEndings.toEditor(value, this.lineEndingInfo), LOCAL_ORIGIN);
  }

  /** Minimal LF-coordinate patch keeps CodeMirror and Y.Text positions aligned for CRLF files. */
  private updateEditorText(value:string, origin:unknown):void {
    const before = this.ytext.toString();
    if (before === value) return;
    let from = 0;
    while (from < before.length && from < value.length && before[from] === value[from]) from++;
    let end = 0;
    while (end < before.length - from && end < value.length - from && before[before.length - 1 - end] === value[value.length - 1 - end]) end++;
    this.ydoc.transact(() => {
      if (before.length - end > from) this.ytext.delete(from, before.length - end - from);
      if (value.length - end > from) this.ytext.insert(from, value.slice(from, value.length - end));
    }, origin);
  }

  /** Automerge wins: if the two views ever disagree, Y.Text is rebuilt from Automerge. */
  private reconcile():void {
    const expected = this.lineEndings.toEditor(typeof this.current.text === 'string' ? this.current.text : '', this.lineEndingInfo);
    if (this.ytext.toString() === expected) return;
    console.warn('[Files] Live editor view drifted from Automerge; rebuilding it from Automerge.');
    this.updateEditorText(expected, AUTOMERGE_ORIGIN);
  }

  destroy():void { this.undoManager.destroy(); this.ydoc.destroy() }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { type Compartment, EditorState, type Extension } from '@codemirror/state';
import { drawSelection, EditorView, highlightActiveLine, keymap } from '@codemirror/view';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import type * as Y from 'yjs';
import { DocumentLineEndings } from './DocumentLineEndings';

/** Live editing binds CodeMirror to the Automerge-backed Y.Text; undo then covers only this user's edits. */
export interface EditorCollaboration { ytext:Y.Text; undoManager:Y.UndoManager }

/** Allows a large document editor to publish a debounced text snapshot and flush it before save. */
export interface EditorSnapshotDebounce {
  delayMs:number;
  registerFlush(flush:(() => string | undefined) | undefined):void;
}

export function createEditor(parent:HTMLElement, content:string, readOnly:boolean, markdownMode:boolean, onChange:(content:string) => void, extra:Extension[] = [], collab?:EditorCollaboration|null, readOnlyCompartment?:Compartment, lineSeparatorCompartment?:Compartment, snapshotDebounce?:EditorSnapshotDebounce):EditorView {
  const lineEnding = new DocumentLineEndings().inspect(content);
  const effectiveReadOnly = readOnly || lineEnding.mixed;
  const readOnlyConfig:Extension = [EditorState.readOnly.of(effectiveReadOnly), EditorView.editable.of(!effectiveReadOnly)];
  // Live Y.Text is LF-normalized. Non-live source uses its disk separator; mixed
  // source is read-only and bypasses the editor in TextEditingArea.
  const separator = collab ? '\n' : lineEnding.separator;
  const lineSeparator:Extension = lineEnding.hasLineBreak && !lineEnding.mixed ? EditorState.lineSeparator.of(separator) : [];
  let editorView:EditorView | undefined;
  let snapshotTimer:ReturnType<typeof setTimeout> | undefined;
  let snapshotPending = false;
  const flushSnapshot = ():string | undefined => {
    if (snapshotTimer !== undefined) clearTimeout(snapshotTimer);
    snapshotTimer = undefined;
    if (!snapshotPending || !editorView) return undefined;
    snapshotPending = false;
    const snapshot = editorView.state.doc.toString();
    onChange(snapshot);
    return snapshot;
  };
  const changeListener = EditorView.updateListener.of(update => {
    if (!update.docChanged) return;
    if (!snapshotDebounce) {
      onChange(update.state.doc.toString());
      return;
    }
    snapshotPending = true;
    if (snapshotTimer !== undefined) clearTimeout(snapshotTimer);
    snapshotTimer = setTimeout(flushSnapshot, snapshotDebounce.delayMs);
  });
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: collab ? collab.ytext.toString() : content,
      extensions: [
        collab ? yCollab(collab.ytext, null, { undoManager: collab.undoManager }) : history(), drawSelection(), highlightActiveLine(),
        lineSeparatorCompartment ? lineSeparatorCompartment.of(lineSeparator) : lineSeparator,
        keymap.of([...(collab ? yUndoManagerKeymap : []), ...defaultKeymap, ...(collab ? [] : historyKeymap), indentWithTab]),
        readOnlyCompartment ? readOnlyCompartment.of(readOnlyConfig) : readOnlyConfig,
        markdownMode ? [markdown({ base: markdownLanguage }), EditorView.lineWrapping] : [], ...extra,
        EditorView.theme({
          '&': { color: 'var(--text-primary)', backgroundColor: 'transparent', height: '100%' },
          '.cm-content': { caretColor: 'var(--accent)', padding: '4px 0 80px', fontFamily: markdownMode ? '-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif' : 'var(--font-mono)', fontSize: markdownMode ? '16px' : '14.5px', lineHeight: markdownMode ? '1.75' : '1.8' },
          '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--text-muted)', border: '0', paddingRight: '12px' },
          '.cm-activeLine,.cm-activeLineGutter': { backgroundColor: 'var(--accent-dim, rgba(58,127,160,.06))' },
          '.cm-scroller': { overflow: 'visible' },
          '&.cm-focused': { outline: 'none' },
        }),
        changeListener,
      ],
    }),
  });
  editorView = view;
  snapshotDebounce?.registerFlush(flushSnapshot);
  return view;
}

/** Minimal source patch lets CodeMirror map cursors through remote changes. */
export function textPatch(before:string,after:string){let from=0;while(from<before.length&&from<after.length&&before[from]===after[from])from++;let end=0;while(end<before.length-from&&end<after.length-from&&before[before.length-end-1]===after[after.length-end-1])end++;return{from,to:before.length-end,insert:after.slice(from,after.length-end)};}

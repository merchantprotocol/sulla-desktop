// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { EditorCollaboration, createEditor, textPatch } from './codeMirror';

export interface HtmlSourceEditorAdapterOptions {
  parent: HTMLElement;
  value: string;
  readOnly: boolean;
  onChange: (value: string) => void;
  collab?: EditorCollaboration | null;
  extraExtensions?: Extension[];
  createEditorFn: typeof createEditor;
  textPatchFn: typeof textPatch;
}

/**
 * Bridges SullaHtmlBuilder's externalSourceEditor interface to CodeMirror 6.
 *
 * Uses a Compartment to toggle readOnly/editable dynamically without remounting, falls back
 * gracefully when a lightweight createEditor stub is injected, and safely rebinds the internal
 * EditorView when collaborative live editing arrives asynchronously.
 */
export class HtmlSourceEditorAdapter {
  private readonly parent: HTMLElement;
  private readonly onChange: (value: string) => void;
  private readonly extraExtensions: Extension[];
  private readonly createEditorFn: typeof createEditor;
  private readonly textPatchFn: typeof textPatch;
  private readonly readOnlyCompartment = new Compartment();
  private view: EditorView | null;
  private currentReadOnly: boolean;
  private currentCollab: EditorCollaboration | null;
  private applying = false;
  private destroyed = false;

  constructor(options: HtmlSourceEditorAdapterOptions) {
    this.parent = options.parent;
    this.onChange = options.onChange;
    this.extraExtensions = options.extraExtensions ?? [];
    this.createEditorFn = options.createEditorFn;
    this.textPatchFn = options.textPatchFn;
    this.currentReadOnly = Boolean(options.readOnly);
    this.currentCollab = options.collab ?? null;
    this.view = this.mountView(options.value);
  }

  get isReadOnly(): boolean {
    return this.currentReadOnly;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  setValue(next: string): void {
    if (this.destroyed || !this.view) return;
    const before = this.view.state.doc.toString();

    if (before === next) return;
    this.applying = true;
    try {
      this.view.dispatch({ changes: this.textPatchFn(before, next) });
    } finally {
      this.applying = false;
    }
  }

  getValue(): string {
    if (this.destroyed || !this.view) return '';
    return this.view.state.doc.toString();
  }

  setReadOnly(readOnly: boolean): void {
    const next = Boolean(readOnly);

    this.currentReadOnly = next;
    if (this.destroyed || !this.view || typeof this.view.dispatch !== 'function') return;

    try {
      const state = this.view.state as EditorState & { config?: unknown };
      if (state && 'config' in state && this.readOnlyCompartment.get(state) === undefined) {
        return;
      }
      this.view.dispatch({
        effects: this.readOnlyCompartment.reconfigure([
          EditorState.readOnly.of(next),
          EditorView.editable.of(!next),
        ]),
      });
    } catch {
      // Graceful fallback for lightweight createEditor stubs without Compartment/dispatch support.
    }
  }

  rebindLive(collab?: EditorCollaboration | null): void {
    if (this.destroyed) return;
    const nextCollab = collab ?? null;

    if (nextCollab === this.currentCollab) return;

    const currentText = this.getValue();
    const hadFocus = Boolean(this.view?.hasFocus);

    this.view?.destroy();
    this.view = null;
    this.currentCollab = nextCollab;
    this.view = this.mountView(currentText);

    if (hadFocus) {
      this.view.focus?.();
    }
  }

  revealRange(from: number, to: number): void {
    if (this.destroyed || !this.view) return;
    this.view.dispatch({
      selection: { anchor: from, head: to },
      effects:   EditorView.scrollIntoView(from, { y: 'center' }),
    });
    this.view.focus();
  }

  focus(): void {
    if (this.destroyed || !this.view) return;
    this.view.focus();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.view?.destroy();
    this.view = null;
    this.currentCollab = null;
  }

  private mountView(initialText: string): EditorView {
    return this.createEditorFn(
      this.parent,
      initialText,
      this.currentReadOnly,
      false,
      next => {
        if (!this.applying && !this.destroyed) {
          this.onChange(next);
        }
      },
      this.extraExtensions,
      this.currentCollab,
      this.readOnlyCompartment,
    );
  }
}

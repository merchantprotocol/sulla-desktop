// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Test support only: drives a real RichDocumentSession (EditorView + Y.Text + UndoManager)
// with real DOM keyboard, text-input and clipboard events, the way a person at the keyboard would.

import { createHash } from 'node:crypto';
import * as Y from 'yjs';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

import { LOCAL_ORIGIN } from '../../automergeYjsBridge';
import { RichDocumentEngine } from '../engine/RichDocumentEngine';
import { RichMarkdownSchemaFactory } from './RichMarkdownSchemaFactory';
import { RichDocumentSession, type RichDocumentSessionCallbacks, type RichEditorUiState, type RichLinkRequest } from './RichDocumentSession';

export interface KeyModifiers { shift?:boolean; mod?:boolean; alt?:boolean }

export class RichSessionEventRecorder implements RichDocumentSessionCallbacks {
  readonly changes:string[] = [];
  readonly uiStates:RichEditorUiState[] = [];
  readonly openedMenus:Array<{ left:number; top:number }> = [];
  readonly links:RichLinkRequest[] = [];
  onChange(source:string):void { this.changes.push(source); }
  onUiState(state:RichEditorUiState):void { this.uiStates.push(state); }
  onOpenBlockMenu(point:{ left:number; top:number }):void { this.openedMenus.push(point); }
  onCloseBlockMenu():void {}
  onLinkRequest(request:RichLinkRequest):void { this.links.push(request); }
  onInsertImage():void {}
  onEditSourceRange():void {}
}

/** jsdom has no layout; ProseMirror's coords/scroll helpers need these to exist. */
export class JsdomLayoutShim {
  private readonly originals = {
    rects:          Range.prototype.getClientRects,
    bounding:       Range.prototype.getBoundingClientRect,
    elementRects:   Element.prototype.getClientRects,
    scrollIntoView: Element.prototype.scrollIntoView,
  };

  install():void {
    const box = () => ({ left:0, top:0, right:0, bottom:0, width:0, height:0, x:0, y:0, toJSON:() => ({}) }) as DOMRect;
    const emptyList = () => Object.assign([], { item:() => null }) as unknown as DOMRectList;
    Range.prototype.getClientRects = emptyList;
    Range.prototype.getBoundingClientRect = box;
    Element.prototype.getClientRects = emptyList;
    Element.prototype.scrollIntoView = () => undefined;
  }

  restore():void {
    Range.prototype.getClientRects = this.originals.rects;
    Range.prototype.getBoundingClientRect = this.originals.bounding;
    Element.prototype.getClientRects = this.originals.elementRects;
    Element.prototype.scrollIntoView = this.originals.scrollIntoView;
  }
}

export class RichEditorTestHarness {
  readonly document = new Y.Doc();
  readonly text = this.document.getText('text');
  readonly undoManager:Y.UndoManager;
  readonly callbacks = new RichSessionEventRecorder();
  readonly engine = new RichDocumentEngine(new RichMarkdownSchemaFactory().create());
  readonly host = globalThis.document.createElement('div');
  readonly session:RichDocumentSession;
  private readonly layout = new JsdomLayoutShim();

  constructor(readonly initialSource:string, readOnly = false, captureTimeout = 500) {
    this.document.transact(() => this.text.insert(0, initialSource), LOCAL_ORIGIN);
    this.undoManager = new Y.UndoManager(this.text, { trackedOrigins:new Set([LOCAL_ORIGIN]), captureTimeout });
    this.session = new RichDocumentSession(this.engine, { ytext:this.text, undoManager:this.undoManager }, initialSource, readOnly, this.callbacks);
  }

  static sha256(value:string):string { return createHash('sha256').update(value, 'utf8').digest('hex'); }

  get view():EditorView { return this.session.editorView!; }

  /** What a save writes to disk right now (the bound Y.Text). */
  get saved():string { return this.text.toString(); }

  mount():this {
    this.layout.install();
    globalThis.document.body.append(this.host);
    this.session.mount(this.host);
    return this;
  }

  destroy():void {
    this.session.destroy();
    this.undoManager.destroy();
    this.document.destroy();
    this.host.remove();
    this.layout.restore();
  }

  /** Dispatches a real keydown on the editor DOM. Returns true when the editor handled it (preventDefault). */
  press(key:string, modifiers:KeyModifiers = {}):boolean {
    const event = new KeyboardEvent('keydown', {
      key,
      code:      key.length === 1 ? `Key${ key.toUpperCase() }` : key,
      shiftKey:  Boolean(modifiers.shift),
      ctrlKey:   Boolean(modifiers.mod),
      altKey:    Boolean(modifiers.alt),
      bubbles:   true,
      cancelable:true,
    });
    this.view.dom.dispatchEvent(event);
    return event.defaultPrevented;
  }

  /**
   * Types characters one at a time through the view's handleTextInput chain (input rules, slash menu),
   * falling back to the browser's default insertion exactly as ProseMirror's DOM observer would.
   */
  type(characters:string):void {
    for (const character of characters) {
      const { from, to } = this.view.state.selection;
      const insert = () => this.view.state.tr.insertText(character, from, to);
      const handled = this.view.someProp('handleTextInput', handler => handler(this.view, from, to, character, insert));
      if (!handled) this.view.dispatch(insert());
    }
  }

  /** Fires a real paste ClipboardEvent at the editor DOM. */
  paste(data:Record<string, string>):boolean {
    const event = new Event('paste', { bubbles:true, cancelable:true }) as ClipboardEvent;
    const clipboardData = { types:Object.keys(data), getData:(format:string) => data[format] ?? '' };
    Object.defineProperty(event, 'clipboardData', { value:clipboardData });
    this.view.dom.dispatchEvent(event);
    return event.defaultPrevented;
  }

  /** Puts the caret right after the first occurrence of `text` (or at its start when `atStart`). */
  caretAt(text:string, atStart = false):number {
    const position = this.findText(text);
    const target = atStart ? position : position + text.length;
    this.view.dispatch(this.view.state.tr.setSelection(TextSelection.create(this.view.state.doc, target)));
    return target;
  }

  select(fromText:string, toText:string):void {
    const from = this.findText(fromText), to = this.findText(toText) + toText.length;
    this.view.dispatch(this.view.state.tr.setSelection(TextSelection.create(this.view.state.doc, from, to)));
  }

  findText(text:string):number {
    let found = -1;
    this.view.state.doc.descendants((node, position) => {
      if (found >= 0) return false;
      if (node.isText && node.text?.includes(text)) found = position + node.text.indexOf(text);
      return true;
    });
    if (found < 0) throw new Error(`Text not found in editor: ${ JSON.stringify(text) }`);
    return found;
  }

  /** Type names from the caret's textblock up to the document, innermost first. */
  ancestry():string[] {
    const $from = this.view.state.selection.$from, names:string[] = [];
    for (let depth = $from.depth; depth > 0; depth--) names.push($from.node(depth).type.name);
    return names;
  }

  topLevel():ProseMirrorNode[] {
    const nodes:ProseMirrorNode[] = [];
    this.view.state.doc.forEach(node => nodes.push(node));
    return nodes;
  }

  undo():void { this.press('z', { mod:true }); }
  redo():void { this.press('z', { mod:true, shift:true }); }
}

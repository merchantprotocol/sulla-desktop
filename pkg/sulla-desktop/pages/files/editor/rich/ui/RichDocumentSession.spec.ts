// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import * as Y from 'yjs';
import { EditorState, TextSelection } from 'prosemirror-state';
import { describe, expect, it, vi } from 'vitest';

import { LOCAL_ORIGIN } from '../../automergeYjsBridge';
import { RichDocumentEngine } from '../engine/RichDocumentEngine';
import { RichMarkdownSchemaFactory } from './RichMarkdownSchemaFactory';
import { RichDocumentSession, type RichDocumentSessionCallbacks, type RichEditorUiState, type RichLinkRequest } from './RichDocumentSession';

class RichSessionCallbackRecorder implements RichDocumentSessionCallbacks {
  readonly changes:string[]=[];
  readonly uiStates:RichEditorUiState[]=[];
  readonly openedMenus:Array<{left:number;top:number}>=[];
  readonly links:RichLinkRequest[]=[];
  onChange(source:string):void{this.changes.push(source)}
  onUiState(state:RichEditorUiState):void{this.uiStates.push(state)}
  onOpenBlockMenu(point:{left:number;top:number}):void{this.openedMenus.push(point)}
  onCloseBlockMenu():void{}
  onLinkRequest(request:RichLinkRequest):void{this.links.push(request)}
  onInsertImage():void{}
  onEditSourceRange():void{}
}

class RichSessionHarness {
  readonly document=new Y.Doc();
  readonly text=this.document.getText('text');
  readonly undoManager:Y.UndoManager;
  readonly callbacks=new RichSessionCallbackRecorder();
  readonly engine=new RichDocumentEngine(new RichMarkdownSchemaFactory().create());
  readonly host=globalThis.document.createElement('div');
  readonly session:RichDocumentSession;

  constructor(readonly initialSource:string){
    this.document.transact(()=>this.text.insert(0,initialSource),LOCAL_ORIGIN);
    this.undoManager=new Y.UndoManager(this.text,{trackedOrigins:new Set([LOCAL_ORIGIN])});
    this.session=new RichDocumentSession(this.engine,{ytext:this.text,undoManager:this.undoManager},initialSource,false,this.callbacks);
  }

  mount():void{document.body.append(this.host);this.session.mount(this.host)}

  destroy():void{this.session.destroy();this.undoManager.destroy();this.document.destroy();this.host.remove()}
}

describe('RichDocumentSession', () => {
  // risk: data integrity — a slash typed into an empty text block opens the menu instead of entering source text.
  it('opens the block menu for slash input without changing the bound document', () => {
    const harness=new RichSessionHarness('hello');
    harness.mount();
    const view=harness.session.editorView!;
    const paragraph=view.state.schema.nodes.paragraph.create();
    const emptyDocument=view.state.schema.nodes.doc.create(null,[paragraph]);
    view.updateState(EditorState.create({doc:emptyDocument}));
    vi.spyOn(view,'coordsAtPos').mockReturnValue({left:20,right:20,top:30,bottom:40} as DOMRect);
    vi.spyOn(view.dom,'getBoundingClientRect').mockReturnValue({left:5,right:5,top:10,bottom:10} as DOMRect);
    let handled=false;
    view.someProp('handleTextInput',handler=>{handled=handler(view,1,1,'/');return handled});

    expect(handled).toBe(true);
    expect(harness.callbacks.openedMenus).toEqual([{left:15,top:38}]);
    expect(harness.text.toString()).toBe('hello');
    expect(harness.callbacks.changes).toEqual([]);
    harness.destroy();
  });

  // risk: data accuracy — Mod-K must open link editing for the exact selected text.
  it('opens link editing with the selected text on Mod-K', () => {
    const harness=new RichSessionHarness('hello');
    harness.mount();
    const view=harness.session.editorView!;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc,1,6)));
    vi.spyOn(view,'coordsAtPos').mockReturnValue({left:20,right:20,top:30,bottom:40} as DOMRect);
    vi.spyOn(view.dom,'getBoundingClientRect').mockReturnValue({left:5,right:5,top:10,bottom:10} as DOMRect);
    const event=new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true});
    let handled=false;
    view.someProp('handleKeyDown',handler=>{handled=handler(view,event);return handled});

    expect(handled).toBe(true);
    expect(harness.callbacks.links).toEqual([{mode:'create',href:'',label:'hello',left:15,top:38}]);
    harness.destroy();
  });

  // risk: data integrity — pasted HTML is reduced to literal plain text, never rich markup.
  it('pastes only the plain-text clipboard representation', () => {
    const harness=new RichSessionHarness('hello');
    harness.mount();
    const view=harness.session.editorView!;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc,6)));
    const getData=vi.fn((format:string)=>format==='text/plain'?'bold':'<strong>bold</strong>');
    const preventDefault=vi.fn();
    const event={clipboardData:{getData},preventDefault} as unknown as ClipboardEvent;
    let handled=false;
    view.someProp('handlePaste',handler=>{handled=handler(view,event);return handled});

    expect(handled).toBe(true);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(getData).toHaveBeenCalledExactlyOnceWith('text/plain');
    expect(view.state.doc.textContent).toBe('hellobold');
    expect(view.state.doc.rangeHasMark(6,10,view.state.schema.marks.strong)).toBe(false);
    harness.destroy();
  });

  // risk: data integrity — rich and View Source changes must share the same Y.Text and undo history.
  it('shares one Y.Text and UndoManager across rich and View Source edits, and emits toolbar state', () => {
    const harness=new RichSessionHarness('hello');
    harness.mount();
    const view=harness.session.editorView!;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc,1,6)));
    harness.session.execute('bold');

    expect(harness.text.toString()).toBe('**hello**');
    expect(harness.callbacks.uiStates.at(-1)?.active.bold).toBe(true);
    expect(harness.undoManager.undoStack).toHaveLength(1);

    harness.undoManager.undo();
    expect(harness.text.toString()).toBe('hello');
    harness.session.replaceSourceText('edited in View Source');
    expect(harness.text.toString()).toBe('edited in View Source');
    expect(harness.undoManager.undoStack).toHaveLength(1);
    harness.undoManager.undo();
    expect(harness.text.toString()).toBe('hello');
    expect(harness.session.currentSource).toBe('hello');
    harness.destroy();
  });

  // risk: data integrity — remote source updates must wait until IME composition finishes.
  it('defers remote source replacement until composition ends', () => {
    const harness=new RichSessionHarness('hello');
    harness.mount();
    const view=harness.session.editorView!;
    let composing=true;
    Object.defineProperty(view,'composing',{configurable:true,get:()=>composing});
    harness.session.syncExternalSource('remote text');

    expect(harness.text.toString()).toBe('remote text');
    expect(view.state.doc.textContent).toBe('hello');
    harness.session.flushDeferredSource();
    expect(view.state.doc.textContent).toBe('hello');
    composing=false;
    harness.session.flushDeferredSource();
    expect(view.state.doc.textContent).toBe('remote text');
    harness.destroy();
  });

  // risk: visual overlap — opening a file with leading front-matter must not show a floating selection toolbar over the main toolbar.
  it('omits selectionBox for leading front-matter node selections without text selection', () => {
    const harness=new RichSessionHarness('---\nstatus: Draft\n---\n\n# Heading');
    const states:Array<{selectionBox:{left:number;top:number}|null;selectedText:string}>=[];
    harness.callbacks.onUiState=state=>{states.push({selectionBox:state.selectionBox,selectedText:state.selectedText})};
    harness.mount();

    expect(states.at(-1)).toEqual({selectionBox:null,selectedText:''});
    harness.destroy();
  });
});

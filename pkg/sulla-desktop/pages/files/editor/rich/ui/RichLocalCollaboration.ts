// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as Y from 'yjs';
import { DocumentLineEndings, type DocumentLineEndingInfo } from '../../DocumentLineEndings';
import { AUTOMERGE_ORIGIN, LOCAL_ORIGIN } from '../../automergeYjsBridge';
import type { EditorCollaboration } from '../../codeMirror';

/** Gives source and rich views one local Y.Text/undo stack when live sync is not started. */
export class RichLocalCollaboration {
  readonly ydoc=new Y.Doc();
  readonly ytext=this.ydoc.getText('text');
  readonly undoManager:Y.UndoManager;
  readonly binding:EditorCollaboration;
  private readonly lineEndings=new DocumentLineEndings();
  private readonly lineEndingInfo:DocumentLineEndingInfo;

  constructor(source:string){
    this.lineEndingInfo=this.lineEndings.inspect(source);
    const editorSource=this.lineEndings.toEditor(source,this.lineEndingInfo);
    if(editorSource)this.ydoc.transact(()=>this.ytext.insert(0,editorSource),AUTOMERGE_ORIGIN);
    this.undoManager=new Y.UndoManager(this.ytext,{trackedOrigins:new Set([LOCAL_ORIGIN]),captureTimeout:500});
    this.binding={ytext:this.ytext,undoManager:this.undoManager};
  }

  toEditor(source:string):string{return this.lineEndings.toEditor(source,this.lineEndingInfo)}
  toSource(editorText:string):string{return this.lineEndings.toSource(editorText,this.lineEndingInfo)}

  destroy():void{this.undoManager.destroy();this.ydoc.destroy()}
}

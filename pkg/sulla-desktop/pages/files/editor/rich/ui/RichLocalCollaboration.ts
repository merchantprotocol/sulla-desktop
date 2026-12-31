// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as Y from 'yjs';
import { AUTOMERGE_ORIGIN, LOCAL_ORIGIN } from '../../automergeYjsBridge';
import type { EditorCollaboration } from '../../codeMirror';

/** Gives source and rich views one local Y.Text/undo stack when live sync is not started. */
export class RichLocalCollaboration {
  readonly ydoc=new Y.Doc();
  readonly ytext=this.ydoc.getText('text');
  readonly undoManager:Y.UndoManager;
  readonly binding:EditorCollaboration;

  constructor(source:string){
    if(source)this.ydoc.transact(()=>this.ytext.insert(0,source),AUTOMERGE_ORIGIN);
    this.undoManager=new Y.UndoManager(this.ytext,{trackedOrigins:new Set([LOCAL_ORIGIN])});
    this.binding={ytext:this.ytext,undoManager:this.undoManager};
  }

  destroy():void{this.undoManager.destroy();this.ydoc.destroy()}
}

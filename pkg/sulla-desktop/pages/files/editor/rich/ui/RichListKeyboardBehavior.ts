// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { liftListItem, sinkListItem, splitListItem } from 'prosemirror-schema-list';
import type { Node as ProseMirrorNode, NodeType } from 'prosemirror-model';
import type { Command, EditorState, Transaction } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

/** Owns Enter, Backspace, and indentation behavior inside Markdown list items. */
export class RichListKeyboardBehavior {
  constructor(private readonly canEdit:()=>boolean=()=>true){}

  keymap():Record<string,Command>{
    return{
      Enter:(state,dispatch,view)=>this.enter(state,dispatch,view),
      Backspace:(state,dispatch,view)=>this.outdentAtStart(state,dispatch,view),
      Tab:(state,dispatch,view)=>this.indent(state,dispatch,view),
      'Shift-Tab':(state,dispatch,view)=>this.outdent(state,dispatch,view),
    };
  }

  private enter(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined,view?:EditorView):boolean{
    if(!this.canEdit())return false;
    if(this.isCodeBlock(state.selection.$from.parent))return false;
    const item=this.currentItem(state);
    if(!item)return false;
    const itemType=this.itemType(state);
    if(!itemType)return false;
    if(this.isEmptyItem(item.node))return liftListItem(itemType)(state,dispatch,view);
    const attrs={...item.node.attrs,sourceRange:null,checkboxRange:null};
    if(typeof item.node.attrs.checked==='boolean')attrs.checked=false;
    return splitListItem(itemType,attrs)(state,dispatch,view);
  }

  private outdentAtStart(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined,view?:EditorView):boolean{
    if(!this.canEdit()||!state.selection.empty||state.selection.$from.parentOffset!==0)return false;
    const item=this.currentItem(state),itemType=this.itemType(state);
    return item&&itemType?liftListItem(itemType)(state,dispatch,view):false;
  }

  private indent(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined,view?:EditorView):boolean{
    if(!this.canEdit())return false;
    const item=this.currentItem(state),itemType=this.itemType(state);
    if(!item||!itemType)return false;
    sinkListItem(itemType)(state,dispatch,view);
    return true;
  }

  private outdent(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined,view?:EditorView):boolean{
    if(!this.canEdit())return false;
    const item=this.currentItem(state),itemType=this.itemType(state);
    return item&&itemType?liftListItem(itemType)(state,dispatch,view):false;
  }

  private currentItem(state:EditorState):{node:ProseMirrorNode}|undefined{
    const {$from,$to}=state.selection;
    if(!$from.sameParent($to))return undefined;
    for(let depth=$from.depth;depth>0;depth--){
      const node=$from.node(depth);
      if(node.type.name==='listItem'&&$to.node(depth)===node)return{node};
    }
    return undefined;
  }

  private itemType(state:EditorState):NodeType|undefined{return state.schema.nodes.listItem??state.schema.nodes.list_item}

  private isEmptyItem(item:ProseMirrorNode):boolean{
    return item.childCount===1&&Boolean(item.firstChild?.isTextblock)&&item.firstChild?.content.size===0;
  }

  private isCodeBlock(node:ProseMirrorNode):boolean{return node.type.spec.code===true||node.type.name==='codeBlock'||node.type.name==='code_block'}
}

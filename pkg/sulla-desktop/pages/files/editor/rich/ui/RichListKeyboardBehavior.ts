// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { joinBackward } from 'prosemirror-commands';
import { liftListItem, sinkListItem, splitListItem } from 'prosemirror-schema-list';
import type { Node as ProseMirrorNode, NodeType } from 'prosemirror-model';
import { TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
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
    if(item&&itemType)return liftListItem(itemType)(state,dispatch,view);
    return this.joinPreviousListItem(state,dispatch)||joinBackward(state,dispatch,view);
  }

  private joinPreviousListItem(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined):boolean{
    const {$from}=state.selection;
    if($from.depth!==1||$from.parent.type.name!=='paragraph')return false;
    const currentPosition=$from.before(1),currentBlock=$from.parent;
    let previous:ProseMirrorNode|undefined,previousPosition=-1;
    state.doc.forEach((node,position)=>{
      if(position<currentPosition){previous=node;previousPosition=position}
    });
    if(!previous||previousPosition+previous.nodeSize!==currentPosition||!['bulletList','orderedList'].includes(previous.type.name))return false;
    const lastItem=previous.lastChild;
    const lastBlock=lastItem?.lastChild;
    if(lastItem?.type.name!=='listItem'||!lastBlock?.isTextblock||lastBlock.type!==currentBlock.type)return false;

    const itemPosition=previousPosition+1+previous.content.size-lastItem.nodeSize;
    const blockPosition=itemPosition+1+lastItem.content.size-lastBlock.nodeSize;
    const insertPosition=blockPosition+lastBlock.nodeSize-1;
    const transaction=state.tr.delete(currentPosition,currentPosition+currentBlock.nodeSize);
    if(currentBlock.content.size)transaction.insert(insertPosition,currentBlock.content);
    transaction.setSelection(TextSelection.create(transaction.doc,insertPosition+currentBlock.content.size));
    dispatch?.(transaction.scrollIntoView());
    return true;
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

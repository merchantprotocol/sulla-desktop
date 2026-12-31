// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { exitCode } from 'prosemirror-commands';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { liftTarget } from 'prosemirror-transform';
import type { EditorView } from 'prosemirror-view';

/** Owns context-sensitive block splitting, line breaks, and exits from quotes/code. */
export class RichBlockExitBehavior {
  constructor(private readonly canEdit:()=>boolean=()=>true){}

  keymap():Record<string,Command>{
    return{
      Enter:(state,dispatch,view)=>this.enter(state,dispatch,view),
      'Shift-Enter':(state,dispatch,view)=>this.lineBreak(state,dispatch,view),
      'Mod-Enter':(state,dispatch,view)=>this.exitCodeFromAnywhere(state,dispatch,view),
      ArrowDown:(state,dispatch,view)=>this.exitCodeAtEnd(state,dispatch,view),
    };
  }

  private enter(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined,view?:EditorView):boolean{
    if(!this.canEdit())return false;
    const {$from,$to}=state.selection;
    if(state.selection.empty&&this.isCodeBlock($from.parent)&&$from.parentOffset===$from.parent.content.size&&$from.parent.textContent.endsWith('\n')){
      return this.exitCodeBlock(state,dispatch,view);
    }
    if(state.selection.empty&&$from.parent.isTextblock&&$from.parent.content.size===0&&this.hasAncestor($from,node=>this.isQuote(node))){
      const range=$from.blockRange($to);
      if(!range)return false;
      const target=liftTarget(range);
      if(target===null)return false;
      dispatch?.(state.tr.lift(range,target).scrollIntoView());
      return true;
    }
    if(state.selection.empty&&$from.parent.type.name==='heading'&&$from.parentOffset===$from.parent.content.size){
      const paragraph=state.schema.nodes.paragraph;
      if(!paragraph)return false;
      try{
        dispatch?.(state.tr.split($from.pos,1,[{type:paragraph}]).scrollIntoView());
        return true;
      }catch{return false}
    }
    return false;
  }

  private lineBreak(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined,view?:EditorView):boolean{
    if(!this.canEdit())return false;
    const {$from,$to}=state.selection;
    if(!$from.sameParent($to)||!$from.parent.isTextblock)return false;
    let transaction=state.tr;
    if(this.isCodeBlock($from.parent))transaction=transaction.insertText('\n',$from.pos,$to.pos);
    else{
      const hardBreak=state.schema.nodes.hardBreak;
      if(!hardBreak)return false;
      transaction=transaction.replaceSelectionWith(hardBreak.create());
    }
    dispatch?.(transaction.scrollIntoView());
    view?.focus();
    return true;
  }

  private exitCodeAtEnd(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined,view?:EditorView):boolean{
    const {$from}=state.selection;
    if(!state.selection.empty||!this.isCodeBlock($from.parent)||$from.parentOffset!==$from.parent.content.size)return false;
    return this.exitCodeBlock(state,dispatch,view);
  }

  private exitCodeBlock(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined,view?:EditorView):boolean{
    if(!this.canEdit()||!this.isCodeBlock(state.selection.$from.parent))return false;
    return exitCode(state,dispatch,view);
  }

  private exitCodeFromAnywhere(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined,view?:EditorView):boolean{
    const $from=state.selection.$from;
    if(!this.canEdit()||!this.isCodeBlock($from.parent))return false;
    const atEnd=state.apply(state.tr.setSelection(TextSelection.create(state.doc,$from.end($from.depth))));
    return exitCode(atEnd,dispatch,view);
  }

  private isCodeBlock(node:ProseMirrorNode):boolean{return node.type.spec.code===true||node.type.name==='codeBlock'||node.type.name==='code_block'}
  private isQuote(node:ProseMirrorNode):boolean{return node.type.name==='blockquote'||node.type.name==='blockQuote'}

  private hasAncestor($position:import('prosemirror-model').ResolvedPos,predicate:(node:ProseMirrorNode)=>boolean):boolean{
    for(let depth=$position.depth;depth>0;depth--)if(predicate($position.node(depth)))return true;
    return false;
  }
}

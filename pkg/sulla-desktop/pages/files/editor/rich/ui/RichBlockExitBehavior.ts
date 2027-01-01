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
    if(this.startCodeBlockFromFence(state,dispatch,view))return true;
    const {$from,$to}=state.selection;
    if(state.selection.empty&&this.isCodeBlock($from.parent)&&$from.parentOffset===$from.parent.content.size&&$from.parent.textContent.endsWith('\n')){
      return this.exitCodeAfterBlankLine(state,dispatch,view);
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
    if(!$from.sameParent($to))return false;
    if(!this.isCodeBlock($from.parent)&&!$from.parent.isTextblock&&!this.isTableCell($from.parent))return false;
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
    if(this.isLastDocumentBlock(state))return this.moveIntoTrailingPlaceholder(state,dispatch,view);
    return this.exitCodeBlock(state,dispatch,view);
  }

  /** Moves the caret into the trailing placeholder paragraph below a last code block without changing the document. */
  private moveIntoTrailingPlaceholder(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined,view?:EditorView):boolean{
    if(!this.canEdit())return false;
    const $from=state.selection.$from,after=$from.after($from.depth);
    if(after>=state.doc.content.size)return true;
    const target=TextSelection.findFrom(state.doc.resolve(after),1,true);
    if(!target)return true;
    dispatch?.(state.tr.setSelection(target).scrollIntoView());
    view?.focus();
    return true;
  }

  private isLastDocumentBlock(state:EditorState):boolean{
    const $from=state.selection.$from;
    for(let depth=$from.depth;depth>0;depth--){
      const parent=$from.node(depth-1),currentIndex=$from.index(depth-1);
      for(let index=currentIndex+1;index<parent.childCount;index++){
        const sibling=parent.child(index);
        if(depth===1&&sibling.attrs.trailingPlaceholder===true)continue;
        return false;
      }
    }
    return true;
  }

  private exitCodeBlock(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined,view?:EditorView):boolean{
    if(!this.canEdit()||!this.isCodeBlock(state.selection.$from.parent))return false;
    return exitCode(state,dispatch,view);
  }

  private exitCodeAfterBlankLine(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined,view?:EditorView):boolean{
    if(!this.canEdit()||!this.isCodeBlock(state.selection.$from.parent))return false;
    const {$from}=state.selection;
    if(!$from.parent.textContent.endsWith('\n'))return exitCode(state,dispatch,view);

    const trimTransaction=state.tr.delete($from.end()-1,$from.end());
    const trimmedState=state.apply(trimTransaction);
    let exitTransaction:Transaction|undefined;
    if(!exitCode(trimmedState,transaction=>{exitTransaction=transaction})||!exitTransaction)return false;
    exitTransaction.steps.forEach(step=>trimTransaction.step(step));
    trimTransaction.setSelection(TextSelection.create(trimTransaction.doc,exitTransaction.selection.anchor,exitTransaction.selection.head));
    dispatch?.(trimTransaction.scrollIntoView());
    view?.focus();
    return true;
  }

  private startCodeBlockFromFence(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined,view?:EditorView):boolean{
    const {$from}=state.selection;
    const codeBlock=state.schema.nodes.codeBlock??state.schema.nodes.code_block;
    if(!state.selection.empty||!codeBlock||!$from.parent.isTextblock||$from.parent.type.name!=='paragraph'||$from.parentOffset!==$from.parent.content.size)return false;
    const match=/^```([^\s`]*)$/.exec($from.parent.textContent);
    if(!match)return false;
    const start=$from.start(),end=$from.end();
    const transaction=state.tr.delete(start,end).setBlockType(start,start,codeBlock,{fenced:true,fenceChar:'`',fenceLength:3,fenceInfo:match[1]??'',indent:'',sourceRange:null});
    dispatch?.(transaction.scrollIntoView());
    view?.focus();
    return true;
  }

  private exitCodeFromAnywhere(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined,view?:EditorView):boolean{
    const $from=state.selection.$from;
    if(!this.canEdit()||!this.isCodeBlock($from.parent))return false;
    const atEnd=state.apply(state.tr.setSelection(TextSelection.create(state.doc,$from.end($from.depth))));
    return exitCode(atEnd,dispatch,view);
  }

  private isCodeBlock(node:ProseMirrorNode):boolean{return node.type.spec.code===true||node.type.name==='codeBlock'||node.type.name==='code_block'}
  private isQuote(node:ProseMirrorNode):boolean{return node.type.name==='blockquote'||node.type.name==='blockQuote'}
  private isTableCell(node:ProseMirrorNode):boolean{
    const name=node.type.name.toLowerCase();
    return name.includes('cell')||(name.includes('table')&&name.includes('header'));
  }

  private hasAncestor($position:import('prosemirror-model').ResolvedPos,predicate:(node:ProseMirrorNode)=>boolean):boolean{
    for(let depth=$position.depth;depth>0;depth--)if(predicate($position.node(depth)))return true;
    return false;
  }
}

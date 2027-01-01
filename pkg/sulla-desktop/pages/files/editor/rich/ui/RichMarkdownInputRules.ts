// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { inputRules, InputRule, textblockTypeInputRule, undoInputRule } from 'prosemirror-inputrules';
import type { MarkType, NodeType, Schema } from 'prosemirror-model';
import { findWrapping } from 'prosemirror-transform';
import type { EditorState, Plugin, Transaction } from 'prosemirror-state';

interface UndoableInputRule{transform:Transaction;from:number;to:number;text:string}

/** Converts typed Markdown prefixes and inline delimiters through undoable editor transactions. */
export class RichMarkdownInputRules {
  private inputRulesPlugin?:Plugin;
  private redoRule?:UndoableInputRule;

  constructor(private readonly schema:Schema){}

  plugin():Plugin{
    if(this.inputRulesPlugin)return this.inputRulesPlugin;
    const rules:InputRule[]=[];
    const heading=this.schema.nodes.heading,codeBlock=this.schema.nodes.codeBlock;
    if(heading)rules.push(textblockTypeInputRule(/^(#{1,6})\s$/,heading,match=>({level:match[1].length,marker:match[1],style:'atx',setextMarker:null,prefix:'',sourceRange:null})));
    if(codeBlock)rules.push(textblockTypeInputRule(/^```([^\s`]*) $/,codeBlock,match=>({fenced:true,fenceChar:'`',fenceLength:3,fenceInfo:match[1]??'',indent:'',sourceRange:null})));
    this.addWrapRule(rules,/^>\s$/,this.schema.nodes.blockquote,match=>({marker:'>',prefix:'> ',sourceRange:null}));
    this.addListRule(rules,/^([-+*])\s$/,this.schema.nodes.bulletList,match=>({marker:match[1],tight:true,sourceRange:null}));
    this.addListRule(rules,/^(\d+)([.)])\s$/,this.schema.nodes.orderedList,match=>({order:Number(match[1]),delimiter:match[2],marker:`${match[1]}${match[2]}`,tight:true,sourceRange:null}));
    this.addTaskRule(rules);
    this.addDividerRule(rules);
    const strong=this.schema.marks.strong,em=this.schema.marks.em,code=this.schema.marks.code;
    this.addMarkRule(rules,/\*\*([^*]+)\*\*$/,strong,{delimiter:'**',sourceRange:null});
    this.addMarkRule(rules,/_([^_]+)_$/,em,{delimiter:'_',sourceRange:null});
    this.addMarkRule(rules,/`([^`]+)`$/,code,{delimiter:'`',sourceRange:null});
    this.inputRulesPlugin=inputRules({rules});
    return this.inputRulesPlugin;
  }

  preserveUndoableRule(transaction:Transaction,appliedTransactions:readonly Transaction[],state:EditorState):EditorState{
    if(appliedTransactions.length<2||!this.inputRulesPlugin)return state;
    const undoable=transaction.getMeta(this.inputRulesPlugin);
    return undoable?state.apply(state.tr.setMeta(this.inputRulesPlugin,undoable)):state;
  }

  undo(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined):boolean{
    if(!undoInputRule(state))return false;
    const undoable=this.inputRulesPlugin?.getState(state) as UndoableInputRule|undefined;
    if(dispatch){
      if(!undoable?.transform)return false;
      undoInputRule(state,dispatch);
      this.redoRule=undoable;
    }
    return true;
  }

  redo(state:EditorState,dispatch:((transaction:Transaction)=>void)|undefined):boolean{
    const undoable=this.redoRule;
    if(!undoable?.text)return false;
    const transaction=state.tr;
    const originalSelection=undoable.transform.docs[0].slice(undoable.from,undoable.to);
    transaction.replace(undoable.from,undoable.from+undoable.text.length,originalSelection);
    try{undoable.transform.steps.forEach(step=>transaction.step(step))}
    catch{this.redoRule=undefined;return false}
    this.redoRule=undefined;
    dispatch?.(transaction.scrollIntoView());
    return true;
  }

  discardRedo():void{this.redoRule=undefined}

  private addWrapRule(rules:InputRule[],pattern:RegExp,type:NodeType|undefined,attrs:(match:RegExpMatchArray)=>Record<string,unknown>):void{
    if(!type)return;
    rules.push(new InputRule(pattern,(state,match,start,end)=>this.wrapCurrentBlock(state,start,end,type,attrs(match))));
  }

  private addMarkRule(rules:InputRule[],pattern:RegExp,type:MarkType|undefined,attrs:Record<string,unknown>):void{
    if(!type)return;
    rules.push(new InputRule(pattern,(state,match,start,end)=>{
      const text=match[1]??'';
      if(!text)return null;
      const contentStart=start+match[0].indexOf(text),contentEnd=contentStart+text.length;
      const transaction=state.tr.delete(contentEnd,end).delete(start,contentStart);
      transaction.addMark(start,start+text.length,type.create(attrs));
      transaction.removeStoredMark(type);
      return transaction;
    },{inCodeMark:false}));
  }

  private addListRule(rules:InputRule[],pattern:RegExp,type:NodeType|undefined,attrs:(match:RegExpMatchArray)=>Record<string,unknown>):void{
    this.addWrapRule(rules,pattern,type,attrs);
  }

  private addTaskRule(rules:InputRule[]):void{
    const listType=this.schema.nodes.bulletList,itemType=this.schema.nodes.listItem;
    if(!listType||!itemType)return;
    rules.push(new InputRule(/^\[\s?\]\s$/,(state,_match,start,end)=>{
      const transaction=this.wrapCurrentBlock(state,start,end,listType,{marker:'-',tight:true,sourceRange:null});
      if(!transaction)return null;
      const blockPosition=state.doc.resolve(start).before();
      const mappedPosition=transaction.mapping.map(blockPosition,-1);
      const list=transaction.doc.nodeAt(mappedPosition);
      const itemPosition=mappedPosition+1;
      const item=transaction.doc.nodeAt(itemPosition);
      if(!list||!item||item.type!==itemType)return null;
      transaction.setNodeMarkup(itemPosition,item.type,{...item.attrs,checked:false,checkboxRange:null,sourceRange:null});
      return transaction;
    }));
  }

  private addDividerRule(rules:InputRule[]):void{
    const horizontalRule=this.schema.nodes.horizontalRule;
    if(!horizontalRule)return;
    rules.push(new InputRule(/^---$/,(state,match,start)=>{
      const $start=state.doc.resolve(start),blockFrom=$start.before(),blockTo=$start.after();
      return state.tr.replaceWith(blockFrom,blockTo,horizontalRule.create({marker:match[0],sourceRange:null}));
    }));
  }

  private wrapCurrentBlock(state:import('prosemirror-state').EditorState,start:number,end:number,type:NodeType,attrs:Record<string,unknown>):Transaction|null{
    const $start=state.doc.resolve(start),blockPosition=$start.before();
    let transaction=state.tr.delete(start,end);
    const $block=transaction.doc.resolve(Math.min(blockPosition+1,transaction.doc.content.size));
    const range=$block.blockRange();
    if(!range)return null;
    const wrapping=findWrapping(range,type);
    if(!wrapping)return null;
    transaction=transaction.wrap(range,wrapping);
    const list=transaction.doc.nodeAt(blockPosition);
    if(!list||list.type!==type)return null;
    transaction.setNodeMarkup(blockPosition,type,{...list.attrs,...attrs});
    return transaction;
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { RichToolbarCommand } from './RichEditorActions';

export interface RichBlockMenuItem {
  id:string;
  label:string;
  description:string;
  group:string;
  keywords:string;
  command:RichToolbarCommand;
}

export type RichBlockMenuKeyResult={kind:'insert';item:RichBlockMenuItem}|{kind:'close'}|{kind:'handled'}|{kind:'ignored'};

/** Owns filtering and keyboard selection for the editor's slash menu. */
export class RichBlockMenuModel {
  private itemSet:readonly RichBlockMenuItem[];
  private searchText='';
  private currentIndex=0;

  constructor(items:readonly RichBlockMenuItem[]){this.itemSet=items}

  get query():string{return this.searchText}
  get index():number{return this.currentIndex}
  get items():readonly RichBlockMenuItem[]{
    const query=this.searchText.trim().toLowerCase();
    if(!query)return this.itemSet;
    const terms=query.split(/\s+/).filter(Boolean);
    return this.itemSet.filter(item=>{
      const words=`${item.label} ${item.description} ${item.keywords}`.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      return terms.every(term=>words.some(word=>word.startsWith(term)));
    });
  }
  get selected():RichBlockMenuItem|undefined{return this.items[this.currentIndex]}

  replaceItems(items:readonly RichBlockMenuItem[]):void{this.itemSet=items;this.currentIndex=0}
  setQuery(query:string):void{this.searchText=query;this.currentIndex=0}
  selectIndex(index:number):void{this.currentIndex=Math.max(0,Math.min(index,Math.max(0,this.items.length-1)))}
  move(direction:-1|1):void{
    const length=this.items.length;
    if(!length){this.currentIndex=0;return}
    this.currentIndex=(this.currentIndex+direction+length)%length;
  }
  handleKey(event:KeyboardEvent):RichBlockMenuKeyResult{
    if(event.key==='ArrowDown'){this.move(1);return{kind:'handled'}}
    if(event.key==='ArrowUp'){this.move(-1);return{kind:'handled'}}
    if(event.key==='Home'){this.selectIndex(0);return{kind:'handled'}}
    if(event.key==='End'){this.selectIndex(this.items.length-1);return{kind:'handled'}}
    if(event.key==='Escape')return{kind:'close'}
    if(event.key==='Enter')return this.selected?{kind:'insert',item:this.selected}:{kind:'handled'};
    return{kind:'ignored'};
  }
}

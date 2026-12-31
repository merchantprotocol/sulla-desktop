// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Node as ProseMirrorNode } from 'prosemirror-model';
import type { EditorView, NodeView, ViewMutationRecord } from 'prosemirror-view';

export interface RichSourceRange { from:number; to:number }
export type RichSourceEditHandler=(range:RichSourceRange)=>void;

const opaqueLabels:Record<string,string>={
  htmlBlock:'HTML block', htmlInline:'Inline HTML', footnoteRef:'Footnote reference',
  footnoteDef:'Footnote definition', mathInline:'Inline math',
  mathBlock:'Math block', refLink:'Reference link', rawUnknown:'Unsupported syntax',
};

/** Supplies safe DOM for the S1 schema and source-only chips for opaque markdown. */
export class RichMarkdownNodeView implements NodeView {
  readonly dom:HTMLElement;
  readonly contentDOM?:HTMLElement;
  private currentNode:ProseMirrorNode;
  private readonly editButton?:HTMLButtonElement;

  constructor(
    node:ProseMirrorNode,
    _view:EditorView,
    _getPosition:()=>number|undefined,
    private readonly getReadOnly:()=>boolean,
    private readonly onEditSource:RichSourceEditHandler,
    private readonly onDestroy:()=>void=()=>undefined,
  ){
    this.currentNode=node;
    const name=node.type.name;
    if(opaqueLabels[name]){
      const card=document.createElement(this.isBlockOpaque(name)?'div':'span');
      card.className=`rich-opaque-chip${this.isBlockOpaque(name)?' rich-opaque-card':''}`;
      card.dataset.richNode=name;
      card.contentEditable='false';
      const label=document.createElement('span');
      label.className='rich-opaque-label';
      label.textContent=opaqueLabels[name];
      const button=document.createElement('button');
      button.type='button';
      button.textContent='Edit source';
      button.disabled=getReadOnly();
      button.setAttribute('aria-label',`Edit source for ${opaqueLabels[name]}`);
      button.addEventListener('mousedown',this.preventSelectionChange);
      button.addEventListener('click',this.editSource);
      card.append(label,button);
      this.dom=card;
      this.editButton=button;
      return;
    }

    const spec=this.createStandardDom(node);
    this.dom=spec.dom;
    this.contentDOM=spec.contentDOM;
  }

  update(node:ProseMirrorNode):boolean{
    if(node.type!==this.currentNode.type)return false;
    if(!opaqueLabels[node.type.name]&&this.dom.tagName.toLowerCase()!==this.tagFor(node))return false;
    this.currentNode=node;
    if(this.editButton)this.editButton.disabled=this.getReadOnly();
    this.updateStandardAttributes(node);
    return true;
  }

  setReadOnly(readOnly:boolean):void{if(this.editButton)this.editButton.disabled=readOnly}

  stopEvent(event:Event):boolean{return Boolean(this.editButton?.contains(event.target as Node))}
  ignoreMutation(mutation:ViewMutationRecord):boolean{return mutation.target instanceof Node&&Boolean(this.editButton?.contains(mutation.target))}

  destroy():void{
    this.editButton?.removeEventListener('mousedown',this.preventSelectionChange);
    this.editButton?.removeEventListener('click',this.editSource);
    this.onDestroy();
  }

  private createStandardDom(node:ProseMirrorNode):{dom:HTMLElement;contentDOM?:HTMLElement}{
    const name=node.type.name;
    if(name==='frontMatter'){
      const hidden=document.createElement('div');
      hidden.className='rich-front-matter-hidden';
      hidden.contentEditable='false';
      hidden.setAttribute('aria-hidden','true');
      hidden.style.display='none';
      return{dom:hidden};
    }
    const tag=this.tagFor(node);
    const dom=document.createElement(tag);
    dom.dataset.richNode=name;
    if(name==='codeBlock'){
      const content=document.createElement('code');
      dom.append(content);
      return{dom,contentDOM:content};
    }
    if(['horizontalRule','hardBreak','image'].includes(name)){
      this.updateStandardAttributes(node,dom);
      return{dom};
    }
    this.updateStandardAttributes(node,dom);
    return{dom,contentDOM:dom};
  }

  private tagFor(node:ProseMirrorNode):string{
    switch(node.type.name){
      case'paragraph':return'p';
      case'heading':return`h${Math.min(6,Math.max(1,Number(node.attrs.level)||1))}`;
      case'blockquote':return'blockquote';
      case'bulletList':return'ul';
      case'orderedList':return'ol';
      case'listItem':return'li';
      case'codeBlock':return'pre';
      case'horizontalRule':return'hr';
      case'hardBreak':return'br';
      case'image':return'img';
      case'tableRow':return'tr';
      case'tableHeader':return'th';
      case'tableCell':return'td';
      default:return node.isInline?'span':'div';
    }
  }

  private updateStandardAttributes(node:ProseMirrorNode,target=this.dom):void{
    const element=target as HTMLElement;
    if(node.type.name==='orderedList'){
      const order=Number(node.attrs.order)||1;
      if(order===1)element.removeAttribute('start');
      else element.setAttribute('start',String(order));
    }else if(node.type.name==='image'){
      element.setAttribute('src',String(node.attrs.src??''));
      element.setAttribute('alt',String(node.attrs.alt??''));
      element.setAttribute('loading','lazy');
      const title=node.attrs.title;
      if(typeof title==='string'&&title)element.setAttribute('title',title);
      else element.removeAttribute('title');
    }else if(node.type.name==='tableCell'){
      const align=node.attrs.align;
      if(align==='left'||align==='center'||align==='right')element.style.textAlign=align;
      else element.style.removeProperty('text-align');
    }
  }

  private isBlockOpaque(name:string):boolean{return ['htmlBlock','footnoteDef','frontMatter','mathBlock'].includes(name)}

  private readonly preventSelectionChange=(event:MouseEvent):void=>event.preventDefault();
  private readonly editSource=(event:MouseEvent):void=>{
    event.preventDefault();
    event.stopPropagation();
    if(this.getReadOnly())return;
    const range=this.currentNode.attrs.sourceRange as RichSourceRange|null|undefined;
    if(range&&Number.isFinite(range.from)&&Number.isFinite(range.to))this.onEditSource({from:range.from,to:range.to});
  };
}

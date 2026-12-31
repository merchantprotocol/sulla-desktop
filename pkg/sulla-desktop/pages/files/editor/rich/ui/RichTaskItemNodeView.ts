// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Node as ProseMirrorNode } from 'prosemirror-model';
import type { EditorView, NodeView, ViewMutationRecord } from 'prosemirror-view';

type NodePosition=()=>number|undefined;
type DirtyMarker=(from:number,to:number)=>void;

/** Checkbox NodeView for task-list items; toggles the item's checked source attribute. */
export class RichTaskItemNodeView implements NodeView {
  readonly dom:HTMLLIElement;
  readonly contentDOM:HTMLDivElement;
  private readonly checkbox:HTMLButtonElement;
  private node:ProseMirrorNode;

  constructor(
    node:ProseMirrorNode,
    private readonly view:EditorView,
    private readonly getPosition:NodePosition,
    private readOnly:boolean,
    private readonly markDirty:DirtyMarker,
    private readonly onDestroy:()=>void=()=>undefined,
  ){
    this.node=node;
    this.dom=document.createElement('li');
    this.dom.className='rich-task-item';
    this.checkbox=document.createElement('button');
    this.checkbox.type='button';
    this.checkbox.className='rich-task-checkbox';
    this.checkbox.setAttribute('aria-label','Mark task complete');
    this.checkbox.addEventListener('mousedown',this.preventSelectionChange);
    this.checkbox.addEventListener('click',this.toggle);
    this.contentDOM=document.createElement('div');
    this.contentDOM.className='rich-task-content';
    this.dom.append(this.checkbox,this.contentDOM);
    this.updateCheckbox();
    if(readOnly)this.checkbox.disabled=true;
  }

  update(node:ProseMirrorNode):boolean{
    if(node.type!==this.node.type)return false;
    this.node=node;
    this.updateCheckbox();
    return true;
  }

  setReadOnly(readOnly:boolean):void{this.readOnly=readOnly;this.checkbox.disabled=readOnly}

  stopEvent(event:Event):boolean{return this.checkbox.contains(event.target as Node)}
  ignoreMutation(mutation:ViewMutationRecord):boolean{return mutation.target instanceof Node&&this.checkbox.contains(mutation.target)}

  destroy():void{
    this.checkbox.removeEventListener('mousedown',this.preventSelectionChange);
    this.checkbox.removeEventListener('click',this.toggle);
    this.onDestroy();
  }

  private isChecked(node=this.node):boolean{
    const value=node.attrs.checked??node.attrs.done??node.attrs.isChecked??false;
    return value===true||value==='x'||value==='X';
  }

  private attributeName():string{
    if(Object.prototype.hasOwnProperty.call(this.node.attrs,'checked'))return 'checked';
    if(Object.prototype.hasOwnProperty.call(this.node.attrs,'done'))return 'done';
    if(Object.prototype.hasOwnProperty.call(this.node.attrs,'isChecked'))return 'isChecked';
    return 'checked';
  }

  private updateCheckbox():void{
    const checked=this.isChecked();
    this.dom.classList.toggle('done',checked);
    this.checkbox.classList.toggle('checked',checked);
    this.checkbox.setAttribute('aria-checked',String(checked));
    this.checkbox.setAttribute('aria-label',checked?'Mark task incomplete':'Mark task complete');
    this.checkbox.textContent=checked?'✓':'';
  }

  private readonly preventSelectionChange=(event:MouseEvent):void=>event.preventDefault();
  private readonly toggle=(event:MouseEvent):void=>{
    event.preventDefault();
    event.stopPropagation();
    if(this.readOnly)return;
    const position=this.getPosition();
    if(position===undefined)return;
    const attr=this.attributeName(),checked=this.isChecked();
    this.markDirty(position,position+this.node.nodeSize);
    this.view.dispatch(this.view.state.tr.setNodeMarkup(position,undefined,{...this.node.attrs,[attr]:!checked}));
    this.view.focus();
  };
}

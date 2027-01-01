// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createApp, type App } from 'vue';
import { Fragment, type Node as ProseMirrorNode, type NodeType } from 'prosemirror-model';
import { TextSelection } from 'prosemirror-state';
import type { EditorView, NodeView, ViewMutationRecord } from 'prosemirror-view';
import RichTableControls from './RichTableControls.vue';

type TablePosition=()=>number|undefined;
type DirtyMarker=(from:number,to:number)=>void;
interface TableChange { position:number; end:number; insert?:ProseMirrorNode }

/** Editable table NodeView with toolbar actions that change only affected cells/rows. */
export class RichTableNodeView implements NodeView {
  readonly dom:HTMLElement;
  readonly contentDOM:HTMLTableElement;
  private readonly controlsHost:HTMLElement;
  private readonly affordancesHost:HTMLElement;
  private readonly addRowButton:HTMLButtonElement;
  private readonly addColumnButton:HTMLButtonElement;
  private readonly tabHint:HTMLElement;
  private readonly overflowObserver?:ResizeObserver;
  private controlsApp?:App;
  private currentNode:ProseMirrorNode;
  private focusedRow=0;
  private focusedColumn=0;
  private rowShape=0;
  private columnShape=0;
  private headerShape=false;
  private headerEnabled=true;

  constructor(
    node:ProseMirrorNode,
    private readonly view:EditorView,
    private readonly getPosition:TablePosition,
    private readOnly:boolean,
    private readonly markDirty:DirtyMarker,
    private readonly onDestroy:()=>void=()=>undefined,
  ){
    this.currentNode=node;
    this.dom=document.createElement('div');
    this.dom.className='rich-table-wrap';
    this.controlsHost=document.createElement('div');
    this.controlsHost.className='rich-table-controls-host';
    this.contentDOM=document.createElement('table');
    this.contentDOM.className='rich-table';
    this.affordancesHost=document.createElement('div');
    this.affordancesHost.className='rich-table-affordances-host';
    this.addRowButton=document.createElement('button');
    this.addRowButton.type='button';
    this.addRowButton.className='rich-table-add-row';
    this.addRowButton.setAttribute('aria-label','Add row below');
    this.addRowButton.title='Add row below';
    this.addRowButton.textContent='＋';
    this.addColumnButton=document.createElement('button');
    this.addColumnButton.type='button';
    this.addColumnButton.className='rich-table-add-column';
    this.addColumnButton.setAttribute('aria-label','Add column right');
    this.addColumnButton.title='Add column right';
    this.addColumnButton.textContent='＋';
    this.addRowButton.disabled=readOnly;
    this.addColumnButton.disabled=readOnly;
    this.tabHint=document.createElement('div');
    this.tabHint.className='rich-table-tab-hint';
    this.tabHint.innerHTML='<kbd>Tab</kbd> next cell <kbd>⇧Tab</kbd> back';
    this.affordancesHost.append(this.addColumnButton,this.addRowButton,this.tabHint);
    this.dom.append(this.controlsHost,this.contentDOM,this.affordancesHost);
    if(typeof ResizeObserver!=='undefined'){
      this.overflowObserver=new ResizeObserver(this.syncOverflowCue);
      this.overflowObserver.observe(this.dom);
      this.overflowObserver.observe(this.contentDOM);
    }
    this.addRowButton.addEventListener('mousedown',this.preventAffordanceFocus);
    this.addColumnButton.addEventListener('mousedown',this.preventAffordanceFocus);
    this.addRowButton.addEventListener('click',this.addRowFromAffordance);
    this.addColumnButton.addEventListener('click',this.addColumnFromAffordance);
    this.recordShape(node);
    if(!readOnly)this.mountControls();
    this.dom.addEventListener('focusin',this.handleFocusIn);
    this.dom.addEventListener('click',this.handleInteraction);
    this.view.dom.addEventListener('keyup',this.handleInteraction);
    queueMicrotask(()=>{this.syncCellAffordances();this.syncOverflowCue()});
  }

  update(node:ProseMirrorNode):boolean{
    if(node.type!==this.currentNode.type)return false;
    const nextHeader=node.firstChild?.firstChild?.type.name.toLowerCase().includes('header')??false;
    const shapeChanged=node.childCount!==this.rowShape||this.maxColumnCount(node)!==this.columnShape||nextHeader!==this.headerShape;
    this.currentNode=node;
    this.recordShape(node);
    if(shapeChanged&&!this.readOnly)this.mountControls();
    this.syncCellAffordances();
    this.syncOverflowCue();
    return true;
  }

  setReadOnly(readOnly:boolean):void{
    if(this.readOnly===readOnly)return;
    this.readOnly=readOnly;
    if(readOnly){this.controlsApp?.unmount();this.controlsApp=undefined}
    else this.mountControls();
    this.addRowButton.disabled=readOnly;
    this.addColumnButton.disabled=readOnly;
  }

  stopEvent(event:Event):boolean{return this.controlsHost.contains(event.target as Node)||this.affordancesHost.contains(event.target as Node)}
  ignoreMutation(mutation:ViewMutationRecord):boolean{
    if(!(mutation.target instanceof Node))return false;
    if(this.controlsHost.contains(mutation.target)||this.affordancesHost.contains(mutation.target))return true;
    return mutation.type==='attributes'&&mutation.attributeName==='class'&&(
      mutation.target===this.dom||(mutation.target instanceof Element&&Boolean(mutation.target.closest('th,td')))
    );
  }

  destroy():void{
    this.dom.removeEventListener('focusin',this.handleFocusIn);
    this.dom.removeEventListener('click',this.handleInteraction);
    this.view.dom.removeEventListener('keyup',this.handleInteraction);
    this.overflowObserver?.disconnect();
    this.addRowButton.removeEventListener('mousedown',this.preventAffordanceFocus);
    this.addColumnButton.removeEventListener('mousedown',this.preventAffordanceFocus);
    this.addRowButton.removeEventListener('click',this.addRowFromAffordance);
    this.addColumnButton.removeEventListener('click',this.addColumnFromAffordance);
    this.controlsApp?.unmount();
    this.controlsApp=undefined;
    this.onDestroy();
  }

  private readonly handleFocusIn=(event:FocusEvent):void=>{
    const target=event.target;
    if(!(target instanceof HTMLElement))return;
    const cell=target.closest('th,td');
    const row=cell?.parentElement;
    if(!cell||!row)return;
    const index=Array.from(this.contentDOM.rows).indexOf(row as HTMLTableRowElement);
    if(index>=0)this.focusedRow=index;
    this.focusedColumn=Array.from(row.children).indexOf(cell);
    this.syncCellAffordances();
  };

  private readonly handleInteraction=():void=>this.syncCellAffordances();
  private readonly syncOverflowCue=():void=>{
    this.dom.classList.toggle('is-overflowing',this.dom.scrollWidth>this.dom.clientWidth+1);
  };
  private readonly preventAffordanceFocus=(event:MouseEvent):void=>event.preventDefault();
  private readonly addRowFromAffordance=(event:MouseEvent):void=>{event.preventDefault();this.insertRow('below')};
  private readonly addColumnFromAffordance=(event:MouseEvent):void=>{event.preventDefault();this.insertColumn('right')};

  private syncCellAffordances():void{
    const active=this.selectionIsInsideTable()?this.activeCellIndices():undefined;
    const rows=Array.from(this.contentDOM.rows);
    this.syncStatusClasses(rows);
    rows.forEach((row,rowIndex)=>{
      Array.from(row.cells).forEach((cell,columnIndex)=>{
        cell.classList.toggle('rich-cell-focused',active?.row===rowIndex&&active.column===columnIndex);
        cell.classList.toggle('rich-cell-column-selected',active?.column===columnIndex);
      });
    });
  }

  private syncStatusClasses(rows:HTMLTableRowElement[]):void{
    const statusColumn=Array.from(rows[0]?.cells??[]).findIndex(cell=>cell.textContent?.trim().toLocaleLowerCase()==='status');
    rows.forEach((row,rowIndex)=>{
      Array.from(row.cells).forEach((cell,columnIndex)=>{
        cell.classList.remove('rich-status-done','rich-status-review','rich-status-open','rich-status-not-started');
        if(rowIndex===0||columnIndex!==statusColumn)return;
        const status=cell.textContent?.trim().toLocaleLowerCase();
        const statusClass=status==='done'?'rich-status-done':status==='in review'?'rich-status-review':status==='2 bugs open'?'rich-status-open':status==='not started'?'rich-status-not-started':undefined;
        if(statusClass)cell.classList.add(statusClass);
      });
    });
  }

  private selectionIsInsideTable():boolean{
    const position=this.tablePosition();
    if(position===undefined)return false;
    const {$head}=this.view.state.selection;
    for(let depth=$head.depth;depth>0;depth--){
      if($head.before(depth)===position&&$head.node(depth).type===this.currentNode.type)return true;
    }
    return false;
  }

  private mountControls():void{
    this.controlsApp?.unmount();
    const hasHeader=this.hasHeaderNodeType()?this.structuralHeaderPresent():this.headerEnabled;
    this.controlsApp=createApp(RichTableControls,{
      hasHeader,
      canDeleteRow:this.currentNode.childCount>1,
      canDeleteColumn:this.maxColumnCount(this.currentNode)>0,
      onToggleHeader:()=>this.toggleHeader(),
      onRowAbove:()=>this.insertRow('above'),
      onRowBelow:()=>this.insertRow('below'),
      onDeleteRow:()=>this.deleteRow(),
      onColumnLeft:()=>this.insertColumn('left'),
      onColumnRight:()=>this.insertColumn('right'),
      onDeleteColumn:()=>this.deleteColumn(),
      onDeleteTable:()=>this.deleteTable(),
    });
    this.controlsApp.mount(this.controlsHost);
  }

  private recordShape(node:ProseMirrorNode):void{
    this.rowShape=node.childCount;
    this.columnShape=this.maxColumnCount(node);
    this.headerShape=this.structuralHeaderPresent(node);
    if(this.hasHeaderNodeType())this.headerEnabled=this.headerShape;
    this.contentDOM.classList.toggle('rich-table-header-off',!this.headerEnabled);
  }

  private maxColumnCount(node:ProseMirrorNode):number{
    let count=0;
    node.forEach(row=>{count=Math.max(count,row.childCount)});
    return count;
  }

  private tablePosition():number|undefined{
    const position=this.getPosition();
    return typeof position==='number'?position:undefined;
  }

  private rowPosition(tablePosition:number,rowIndex:number):number|undefined{
    let result:number|undefined;
    this.currentNode.forEach((_,offset,index)=>{if(index===rowIndex)result=tablePosition+1+offset});
    return result;
  }

  private cellPosition(tablePosition:number,rowIndex:number,columnIndex:number):number|undefined{
    const row=this.currentNode.child(rowIndex);
    if(!row)return undefined;
    let result:number|undefined;
    row.forEach((_,offset,index)=>{if(index===columnIndex)result=tablePosition+2+this.rowOffset(rowIndex)+offset});
    return result;
  }

  private rowOffset(rowIndex:number):number{
    let result=0;
    for(let index=0;index<rowIndex;index++)result+=this.currentNode.child(index).nodeSize;
    return result;
  }

  private createEmptyCell(type:NodeType):ProseMirrorNode|null{return type.createAndFill()}

  private createRow(template:ProseMirrorNode):ProseMirrorNode|null{
    const cells:ProseMirrorNode[]=[];
    for(let index=0;index<template.childCount;index++){
      const cell=this.createEmptyCell(template.child(index).type);
      if(!cell)return null;
      cells.push(cell);
    }
    return template.type.createAndFill(template.attrs,Fragment.fromArray(cells),template.marks);
  }

  private activeCellIndices():{row:number;column:number}{
    const maxCols=Math.max(0,this.maxColumnCount(this.currentNode)-1);
    const fallback={row:Math.min(this.focusedRow,Math.max(0,this.currentNode.childCount-1)),column:Math.min(this.focusedColumn,maxCols)};
    const tablePos=this.tablePosition();
    if(tablePos===undefined)return fallback;
    const { $from }=this.view.state.selection;
    for(let depth=$from.depth;depth>0;depth--){
      if($from.before(depth)===tablePos&&$from.node(depth).type===this.currentNode.type){
        const row=$from.index(depth);
        const column=depth+1<=$from.depth?$from.index(depth+1):fallback.column;
        return{row,column};
      }
    }
    return fallback;
  }

  private insertRow(direction:'above'|'below'):void{
    if(this.readOnly||this.currentNode.childCount===0)return;
    const tablePosition=this.tablePosition();
    if(tablePosition===undefined)return;
    const active=this.activeCellIndices();
    const rowIndex=Math.min(active.row,this.currentNode.childCount-1);
    this.focusedRow=rowIndex;
    this.focusedColumn=active.column;
    const currentRow=this.currentNode.child(rowIndex);
    const template=rowIndex===0&&direction==='below'&&this.currentNode.childCount>1?this.currentNode.child(1):currentRow;
    const row=this.createRow(template);
    const rowPosition=this.rowPosition(tablePosition,rowIndex);
    if(!row||rowPosition===undefined)return;
    const insertPosition=direction==='above'?rowPosition:rowPosition+currentRow.nodeSize;
    this.applyChanges([{position:insertPosition,end:insertPosition,insert:row}]);
    this.focusedRow=direction==='above'?rowIndex:rowIndex+1;
    this.focusCell(0);
  }

  private deleteRow():void{
    if(this.readOnly||this.currentNode.childCount<=1)return;
    const tablePosition=this.tablePosition();
    if(tablePosition===undefined)return;
    const active=this.activeCellIndices();
    const rowIndex=Math.min(active.row,this.currentNode.childCount-1);
    this.focusedRow=rowIndex;
    this.focusedColumn=active.column;
    const row=this.currentNode.child(rowIndex),position=this.rowPosition(tablePosition,rowIndex);
    if(position===undefined)return;
    this.applyChanges([{position,end:position+row.nodeSize}]);
    this.focusedRow=Math.min(rowIndex,this.currentNode.childCount-1);
    this.focusCell(Math.min(this.focusedColumn,this.currentNode.child(this.focusedRow).childCount-1));
  }

  private insertColumn(direction:'left'|'right'):void{
    if(this.readOnly||this.currentNode.childCount===0)return;
    const tablePosition=this.tablePosition();
    if(tablePosition===undefined)return;
    const active=this.activeCellIndices();
    this.focusedRow=active.row;
    this.focusedColumn=active.column;
    const maxColumns=this.maxColumnCount(this.currentNode);
    const insertAt=Math.min(maxColumns,direction==='left'?this.focusedColumn:this.focusedColumn+1);
    const nextAlign=this.currentAlignments();
    nextAlign.splice(insertAt,0,null);
    const changes:TableChange[]=[];
    this.currentNode.forEach((row,rowOffset,rowIndex)=>{
      if(row.childCount===0)return;
      const reference=row.child(Math.min(insertAt,row.childCount-1));
      const cell=this.createEmptyCell(reference.type);
      if(!cell)return;
      let localOffset=0;
      if(insertAt<row.childCount){for(let index=0;index<insertAt;index++)localOffset+=row.child(index).nodeSize}
      else localOffset=row.content.size;
      const position=tablePosition+2+rowOffset+localOffset;
      changes.push({position,end:position,insert:cell});
      if(rowIndex===this.focusedRow)this.focusedColumn=insertAt;
    });
    this.applyChanges(changes,nextAlign);
    this.focusCell(this.focusedColumn);
  }

  private deleteColumn():void{
    if(this.readOnly)return;
    if(this.maxColumnCount(this.currentNode)<=1){this.deleteTable();return}
    const tablePosition=this.tablePosition();
    if(tablePosition===undefined)return;
    const active=this.activeCellIndices();
    this.focusedRow=active.row;
    this.focusedColumn=active.column;
    const columnIndex=Math.min(this.focusedColumn,this.maxColumnCount(this.currentNode)-1);
    const nextAlign=this.currentAlignments();
    if(columnIndex<nextAlign.length)nextAlign.splice(columnIndex,1);
    const changes:TableChange[]=[];
    this.currentNode.forEach((row,rowOffset)=>{
      if(columnIndex>=row.childCount)return;
      let localOffset=0;
      for(let index=0;index<columnIndex;index++)localOffset+=row.child(index).nodeSize;
      const cell=row.child(columnIndex),position=tablePosition+2+rowOffset+localOffset;
      changes.push({position,end:position+cell.nodeSize});
    });
    this.applyChanges(changes,nextAlign);
    this.focusedColumn=Math.min(columnIndex,this.maxColumnCount(this.currentNode)-1);
    this.focusCell(this.focusedColumn);
  }

  private currentAlignments():Array<string|null>{
    const columns=this.maxColumnCount(this.currentNode);
    const tableAlign=Array.isArray(this.currentNode.attrs.align)?(this.currentNode.attrs.align as Array<string|null>):[];
    const firstRow=this.currentNode.firstChild;
    return Array.from({length:columns},(_,index)=>{
      const cellAlign=firstRow&&index<firstRow.childCount?(firstRow.child(index).attrs.align as string|null|undefined):undefined;
      return tableAlign[index]??cellAlign??null;
    });
  }

  private toggleHeader():void{
    if(this.readOnly||this.currentNode.childCount===0)return;
    const names=this.view.state.schema.nodes;
    if(!(names.tableHeader||names.table_header)){
      // Markdown's first row is a header; without a schema header node this control changes only its visual treatment.
      this.headerEnabled=!this.headerEnabled;
      this.contentDOM.classList.toggle('rich-table-header-off',!this.headerEnabled);
      this.mountControls();
      return;
    }
    const firstCell=this.currentNode.firstChild?.firstChild;
    if(!firstCell)return;
    const currentlyHeader=firstCell.type.name.toLowerCase().includes('header');
    const nextType=currentlyHeader?(names.tableCell||names.table_cell):(names.tableHeader||names.table_header);
    if(!nextType)return;
    const tablePosition=this.tablePosition();
    if(tablePosition===undefined)return;
    const firstRow=this.currentNode.firstChild;
    if(!firstRow)return;
    const changes:TableChange[]=[];
    let localOffset=0;
    for(let index=0;index<firstRow.childCount;index++){
      const cell=firstRow.child(index),position=tablePosition+2+localOffset;
      const replacement=nextType.createAndFill(cell.attrs,cell.content,cell.marks);
      if(replacement)changes.push({position,end:position+cell.nodeSize,insert:replacement});
      localOffset+=cell.nodeSize;
    }
    this.applyChanges(changes);
  }

  private hasHeaderNodeType():boolean{
    const nodes=this.view.state.schema.nodes;
    return Boolean(nodes.tableHeader||nodes.table_header);
  }

  private structuralHeaderPresent(node=this.currentNode):boolean{
    return node.firstChild?.firstChild?.type.name.toLowerCase().includes('header')??false;
  }

  private deleteTable():void{
    if(this.readOnly)return;
    const position=this.tablePosition();
    if(position===undefined)return;
    this.markDirty(position,position+this.currentNode.nodeSize);
    const transaction=this.view.state.tr.delete(position,position+this.currentNode.nodeSize);
    const paragraphPosition=this.nearestParagraphContentPosition(transaction.doc,position);
    if(paragraphPosition!==undefined){
      transaction.setSelection(TextSelection.near(transaction.doc.resolve(paragraphPosition),1));
    }
    this.view.dispatch(transaction.scrollIntoView());
    this.view.focus();
  }

  private nearestParagraphContentPosition(document:ProseMirrorNode,position:number):number|undefined{
    let nearest:number|undefined,distance=Number.POSITIVE_INFINITY;
    document.forEach((node,nodePosition)=>{
      if(node.type.name!=='paragraph')return;
      const nextDistance=Math.abs(nodePosition-position);
      if(nextDistance<distance){nearest=nodePosition+1;distance=nextDistance}
    });
    return nearest;
  }

  private applyChanges(changes:readonly TableChange[],updatedAlign?:Array<string|null>):void{
    if(!changes.length&&updatedAlign===undefined)return;
    const sorted=[...changes].sort((left,right)=>right.position-left.position);
    const transaction=this.view.state.tr;
    for(const change of sorted){
      if(change.insert)transaction.replaceWith(change.position,change.end,change.insert);
      else transaction.delete(change.position,change.end);
    }
    const preTablePos=this.tablePosition();
    if(updatedAlign!==undefined&&preTablePos!==undefined&&'align'in this.currentNode.attrs){
      transaction.setNodeAttribute(preTablePos,'align',updatedAlign);
    }
    this.view.dispatch(transaction);
    const tablePos=this.tablePosition();
    if(tablePos!==undefined)this.markDirty(tablePos+1,tablePos+Math.max(1,this.currentNode.nodeSize-1));
    this.view.focus();
    this.syncCellAffordances();
  }

  private focusCell(columnIndex:number):void{
    const position=this.tablePosition();
    if(position===undefined)return;
    const rowIndex=Math.min(this.focusedRow,this.currentNode.childCount-1);
    const cellPosition=this.cellPosition(position,rowIndex,columnIndex);
    if(cellPosition===undefined)return;
    const cellNode=this.currentNode.child(rowIndex)?.child(columnIndex);
    const innerOffset=cellNode?.firstChild?.isTextblock?2:1;
    const selection=TextSelection.near(this.view.state.doc.resolve(Math.min(cellPosition+innerOffset,this.view.state.doc.content.size)));
    this.view.dispatch(this.view.state.tr.setSelection(selection).scrollIntoView());
    this.view.focus();
    this.syncCellAffordances();
  }
}

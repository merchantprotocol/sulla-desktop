// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { baseKeymap, setBlockType, toggleMark, wrapIn } from 'prosemirror-commands';
import { Fragment, Slice, type MarkType, type Node as ProseMirrorNode, type NodeType, type Schema } from 'prosemirror-model';
import { keymap } from 'prosemirror-keymap';
import { EditorState, Selection, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import { findWrapping, liftTarget } from 'prosemirror-transform';
import { EditorView, type NodeViewConstructor } from 'prosemirror-view';
import { liftListItem } from 'prosemirror-schema-list';
import type { EditorCollaboration } from '../../codeMirror';
import { LOCAL_ORIGIN } from '../../automergeYjsBridge';
import type { RichDocumentEngine } from '../engine/RichDocumentEngine';
import type { RichToolbarCommand } from './RichEditorActions';
import { RichTableNodeView } from './RichTableNodeView';
import { ActiveTableTracker } from './ActiveTableTracker';
import { RichTaskItemNodeView } from './RichTaskItemNodeView';
import { RichMarkdownNodeView, type RichSourceRange } from './RichMarkdownNodeView';
import { RichPastePolicy } from './RichPastePolicy';
import { LinkTargetPolicy } from './LinkTargetPolicy';
import { RichListKeyboardBehavior } from './RichListKeyboardBehavior';
import { RichBlockExitBehavior } from './RichBlockExitBehavior';
import { RichMarkdownInputRules } from './RichMarkdownInputRules';

export interface RichEditorUiState {
  active:Partial<Record<'bold'|'italic'|'strike'|'code'|'link'|'bulletList'|'orderedList'|'checklist'|'quote'|'codeBlock',boolean>>;
  styleLabel:string;
  selectedText:string;
  selectionBox:RichSelectionBox|null;
  blockTop:number;
  canUndo:boolean;
  canRedo:boolean;
}

export interface RichSelectionBox {
  left:number;
  top:number;
  placement:'above'|'below';
  selectionTop:number;
  selectionBottom:number;
  visibleTop:number;
  visibleBottom:number;
}

export interface RichLinkAnchor {
  selectionTop:number;
  selectionBottom:number;
  bubblePlacement?:'above'|'below';
  visibleTop:number;
  visibleBottom:number;
}

export interface RichLinkRequest {
  mode:'preview'|'edit'|'create';
  href:string;
  label:string;
  left:number;
  top:number;
  anchor?:RichLinkAnchor;
}

export interface RichDocumentSessionCallbacks {
  onChange(source:string):void;
  onUiState(state:RichEditorUiState):void;
  onOpenBlockMenu(point:{left:number;top:number}):void;
  onCloseBlockMenu():void;
  onLinkRequest(request:RichLinkRequest):void;
  onInsertImage():void;
  onEditSourceRange(range:RichSourceRange):void;
}

interface PendingSourceChange { previous:string; next:string }

/** Owns a ProseMirror view bound to the existing Y.Text string and shared undo manager. */
export class RichDocumentSession {
  private view?:EditorView;
  private schema?:Schema;
  private readonly interactiveNodeViews=new Set<{setReadOnly(readOnly:boolean):void}>();
  private source:string;
  private expectedViewSource?:string;
  private pendingSource?:PendingSourceChange;
  private pendingCompositionEdit=false;
  private forcePlainPaste=false;
  private markdownInputRules?:RichMarkdownInputRules;
  private applyingRemote=false;
  private destroyed=false;
  private readonly remoteOrigin=Symbol('rich-source-change');
  private readonly onYTextChanged=():void=>this.receiveYText();

  constructor(
    private readonly engine:RichDocumentEngine,
    private readonly collaboration:EditorCollaboration,
    source:string,
    private readOnly:boolean,
    private readonly callbacks:RichDocumentSessionCallbacks,
    private readonly pastePolicy=new RichPastePolicy(),
    private readonly linkTargets=new LinkTargetPolicy(),
  ){
    this.source=collaboration.ytext.toString()||source;
    collaboration.ytext.observe(this.onYTextChanged);
  }

  get currentSource():string{return this.source}
  get editorView():EditorView|undefined{return this.view}

  sourceRangeForNodeType(typeName:string):RichSourceRange|undefined{
    let found:RichSourceRange|undefined;
    this.view?.state.doc.descendants(node=>{
      if(found||node.type.name!==typeName)return !found;
      const range=node.attrs.sourceRange as RichSourceRange|null|undefined;
      if(range&&Number.isFinite(range.from)&&Number.isFinite(range.to))found={from:range.from,to:range.to};
      return false;
    });
    return found;
  }

  resolveCurrentSourceRange(range:RichSourceRange):RichSourceRange{
    const map=this.engine.loadSourceMap,original=map.source,current=this.source;
    const entry=map.entries().find(candidate=>candidate.sourceRange.from===range.from&&candidate.sourceRange.to===range.to);
    const raw=entry?.raw;
    if(raw===undefined||current.slice(range.from,range.to)===raw)return range;
    let prefix=0;
    while(prefix<original.length&&prefix<current.length&&original[prefix]===current[prefix])prefix+=1;
    let suffix=0;
    while(suffix<original.length-prefix&&suffix<current.length-prefix&&original[original.length-suffix-1]===current[current.length-suffix-1])suffix+=1;
    const oldTo=original.length-suffix,newTo=current.length-suffix,delta=newTo-oldTo;
    if(range.from>=oldTo)return{from:range.from+delta,to:range.to+delta};
    if(range.to<=prefix)return range;
    if(!raw)return{from:Math.min(range.from,current.length),to:Math.min(range.to,current.length)};
    const expected=range.from+Math.max(0,Math.min(delta,range.from-prefix));
    let best=range.from,bestScore=Number.NEGATIVE_INFINITY,offset=current.indexOf(raw);
    while(offset>=0){
      const before=original.slice(Math.max(0,range.from-48),range.from);
      const after=original.slice(range.to,Math.min(original.length,range.to+48));
      const candidateBefore=current.slice(Math.max(0,offset-before.length),offset);
      const candidateAfter=current.slice(offset+raw.length,offset+raw.length+after.length);
      let beforeMatch=0;
      while(beforeMatch<before.length&&before[before.length-beforeMatch-1]===candidateBefore[candidateBefore.length-beforeMatch-1])beforeMatch+=1;
      let afterMatch=0;
      while(afterMatch<after.length&&after[afterMatch]===candidateAfter[afterMatch])afterMatch+=1;
      const score=beforeMatch+afterMatch-Math.abs(offset-expected)/1000;
      if(score>bestScore){bestScore=score;best=offset}
      offset=current.indexOf(raw,offset+1);
    }
    return{from:best,to:best+raw.length};
  }

  selectAtCoordinates(left:number,top:number):void{
    const view=this.view;
    if(!view)return;
    const position=view.posAtCoords({left,top})?.pos;
    if(position===undefined)return;
    const current=view.state.selection;
    if(!current.empty&&position>=current.from&&position<=current.to)return;
    view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(position))));
  }

  mount(host:HTMLElement):void{
    const loaded=this.engine.load(this.source);
    this.schema=loaded.doc.type.schema;
    this.markdownInputRules=new RichMarkdownInputRules(this.schema);
    const state=this.engine.ensureTrailingEditableLines(EditorState.create({
      doc:loaded.doc,
      selection:Selection.findFrom(loaded.doc.resolve(0),1,true)??undefined,
      plugins:[
        this.engine.dirtyTrackingPlugin(),
        new ActiveTableTracker(()=>!this.readOnly).plugin(),
        this.engine.trailingEditableLinePlugin(),
        this.markdownInputRules.plugin(),
        keymap(new RichBlockExitBehavior(()=>!this.readOnly).keymap()),
        keymap(new RichListKeyboardBehavior(()=>!this.readOnly).keymap()),
        keymap(this.createKeymap()),
        keymap(baseKeymap),
      ],
    }));
    this.view=new EditorView(host,{
      state,
      nodeViews:this.createNodeViews(),
      editable:()=>!this.readOnly,
      dispatchTransaction:transaction=>this.dispatch(transaction),
      handleTextInput:(view,from,to,text)=>this.handleTextInput(view,from,to,text),
      handlePaste:(view,event)=>this.handlePaste(view,event),
      handleDOMEvents:{
        click:(view,event)=>this.handleClick(view,event as MouseEvent),
        compositionend:()=>{window.setTimeout(()=>this.flushDeferredSource(),0);return false},
      },
    });
    this.emitUiState();
  }

  destroy():void{
    if(this.destroyed)return;
    this.destroyed=true;
    this.collaboration.ytext.unobserve(this.onYTextChanged);
    this.view?.destroy();
    this.view=undefined;
  }

  setReadOnly(readOnly:boolean):void{
    this.readOnly=readOnly;
    this.view?.setProps({editable:()=>!readOnly});
    this.interactiveNodeViews.forEach(nodeView=>nodeView.setReadOnly(readOnly));
  }

  syncExternalSource(nextSource:string):void{
    if(this.destroyed||nextSource===this.collaboration.ytext.toString())return;
    this.replaceSharedText(nextSource,this.remoteOrigin);
  }

  replaceSourceText(nextSource:string):void{
    if(this.destroyed||this.readOnly||nextSource===this.collaboration.ytext.toString())return;
    this.replaceSharedText(nextSource,LOCAL_ORIGIN);
  }

  flushDeferredSource():void{
    const change=this.pendingSource;
    if(this.view?.composing)return;
    if(change){this.pendingSource=undefined;this.applyRemoteSource(change.previous,change.next)}
    if(this.pendingCompositionEdit&&this.view){
      this.pendingCompositionEdit=false;
      const nextSource=this.engine.serialize(this.view.state);
      if(nextSource!==this.source)this.writeViewSource(nextSource);
    }
  }

  execute(command:RichToolbarCommand):void{
    if(this.readOnly||!this.view)return;
    if(command==='undo'){this.collaboration.undoManager.undo();return}
    if(command==='redo'){this.collaboration.undoManager.redo();return}
    if(command==='link'){this.openLinkEditor();return}
    if(command==='image'){this.callbacks.onInsertImage();return}
    if(command==='bold'){this.toggleMark('strong');return}
    if(command==='italic'){this.toggleMark('em');return}
    if(command==='strike'){this.toggleMark('strike','strikethrough');return}
    if(command==='code'){this.toggleMark('code','inlineCode');return}
    if(command==='paragraph'){this.setTextBlock('paragraph');return}
    if(command.startsWith('heading-')){this.setHeading(Number(command.slice('heading-'.length)));return}
    if(command==='bullet-list'){this.toggleList('bulletList','bullet_list');return}
    if(command==='ordered-list'){this.toggleList('orderedList','ordered_list');return}
    if(command==='checklist'){this.toggleChecklist();return}
    if(command==='quote'){this.toggleBlock('blockquote','blockQuote');return}
    if(command==='code-block'){this.setTextBlock('codeBlock','code_block');return}
    if(command==='table'){this.insertTable();return}
    if(command==='divider'){this.insertNodeType('horizontalRule','thematicBreak','horizontal_rule');return}
  }

  insertTextAtSelection(text:string):void{
    const view=this.view;
    if(this.readOnly||!view||!text)return;
    const {from,to}=view.state.selection;
    this.engine.markDirty(from,to);
    view.dispatch(view.state.tr.insertText(text,from,to).scrollIntoView());
    view.focus();
  }

  applyLink(href:string,label:string):void{
    if(this.readOnly||!this.view)return;
    const mark=this.markType('link');
    if(!mark)return;
    const state=this.view.state,selection=state.selection;
    const target=this.linkTargets.normalize(href);
    if(!target)return;
    let transaction=state.tr;
    if(selection.empty){
      const text=label||target;
      const from=selection.from,to=from+text.length;
      this.engine.markDirty(from,selection.to);
      transaction=transaction.insertText(text,from).addMark(from,to,mark.create({href:target}));
      transaction=transaction.setSelection(TextSelection.create(transaction.doc,to));
    }else{
      this.engine.markDirty(selection.from,selection.to);
      transaction=transaction.removeMark(selection.from,selection.to,mark).addMark(selection.from,selection.to,mark.create({href:target}));
    }
    this.view.dispatch(transaction);
    this.view.focus();
  }

  removeLink():void{
    const view=this.view,mark=this.markType('link');
    if(!view||!mark)return;
    const selection=view.state.selection;
    if(selection.empty)return;
    this.engine.markDirty(selection.from,selection.to);
    view.dispatch(view.state.tr.removeMark(selection.from,selection.to,mark));
    view.focus();
  }

  get selectedPlainText():string{
    const state=this.view?.state;
    if(!state||state.selection.empty)return'';
    const text=state.doc.textBetween(state.selection.from,state.selection.to,'\n','\n');
    if(text)return text;
    const raw:string[]=[];
    state.doc.nodesBetween(state.selection.from,state.selection.to,node=>{
      if(node.isAtom&&typeof node.attrs.raw==='string')raw.push(node.attrs.raw);
    });
    return raw.join('\n');
  }

  deleteSelection():boolean{
    const view=this.view;
    if(this.readOnly||!view||view.state.selection.empty)return false;
    this.engine.markDirty(view.state.selection.from,view.state.selection.to);
    view.dispatch(view.state.tr.deleteSelection().scrollIntoView());
    view.focus();
    return true;
  }

  pasteText(value:string):boolean{
    const view=this.view;
    if(this.readOnly||!view||!value)return false;
    const normalized=value.replace(/\r\n?/g,'\n');
    const schema=view.state.schema;
    const hardBreak=schema.nodes.hardBreak;
    const children:ProseMirrorNode[]=[];
    const lines=normalized.split('\n');
    lines.forEach((line,index)=>{
      if(line)children.push(schema.text(line));
      if(index<lines.length-1&&hardBreak)children.push(hardBreak.create());
    });
    if(!children.length)return false;
    const selection=view.state.selection;
    if(normalized.includes('\n')){
      let cellDepth=-1;
      for(let depth=selection.$from.depth;depth>0;depth--){
        if(this.isTableCellName(selection.$from.node(depth).type.name.toLowerCase())){cellDepth=depth;break}
      }
      if(cellDepth>0){
        const cell=selection.$from.node(cellDepth),cellPosition=selection.$from.before(cellDepth),cellEnd=selection.$from.after(cellDepth);
        const paragraph=schema.nodes.paragraph??cell.firstChild?.type;
        const replacement=paragraph?.createAndFill(null,Fragment.fromArray(children));
        if(replacement){
          this.engine.markDirty(cellPosition+1,cellEnd-1);
          view.dispatch(view.state.tr.replaceWith(cellPosition+1,cellEnd-1,replacement).scrollIntoView());
          view.focus();
          return true;
        }
      }
    }
    this.engine.markDirty(selection.from,selection.to);
    try{
      const transaction=view.state.tr.replaceSelection(new Slice(Fragment.fromArray(children),0,0)).scrollIntoView();
      view.dispatch(transaction);
    }catch{
      view.dispatch(view.state.tr.insertText(normalized,selection.from,selection.to).scrollIntoView());
    }
    view.focus();
    return true;
  }

  insertImage(href:string,alt:string):void{
    if(this.readOnly||!this.view)return;
    const image=this.nodeType('image');
    if(!image)return;
    const src=this.linkTargets.normalize(href);
    if(!src)return;
    const node=image.createAndFill({src,alt});
    if(node)this.insertNodeValue(node);
  }

  private dispatch(transaction:Transaction):void{
    const view=this.view;
    if(!view||this.destroyed)return;
    if(transaction.docChanged)this.markdownInputRules?.discardRedo();
    const applied=view.state.applyTransaction(transaction);
    const nextState=this.markdownInputRules?.preserveUndoableRule(transaction,applied.transactions,applied.state)??applied.state;
    view.updateState(nextState);
    if(transaction.docChanged&&!this.applyingRemote){
      if(view.composing){this.pendingCompositionEdit=true;this.emitUiState();return}
      const nextSource=this.engine.serialize(nextState);
      if(nextSource!==this.source)this.writeViewSource(nextSource);
    }
    this.emitUiState();
  }

  private writeViewSource(nextSource:string):void{
    const previous=this.source;
    this.source=nextSource;
    this.expectedViewSource=nextSource;
    this.replaceSharedText(nextSource,LOCAL_ORIGIN);
    this.expectedViewSource=undefined;
    if(previous!==nextSource)this.callbacks.onChange(nextSource);
  }

  private receiveYText():void{
    if(this.destroyed)return;
    const next=this.collaboration.ytext.toString();
    if(next===this.expectedViewSource){this.source=next;this.expectedViewSource=undefined;return}
    if(next===this.source)return;
    const previous=this.source;
    this.source=next;
    if(this.view?.composing){
      this.pendingSource={previous:this.pendingSource?.previous??previous,next};
      return;
    }
    this.applyRemoteSource(previous,next);
  }

  private applyRemoteSource(previous:string,next:string):void{
    const view=this.view;
    if(!view||this.destroyed)return;
    this.applyingRemote=true;
    try{view.dispatch(this.engine.applyRemote(previous,next,view.state))}
    finally{this.applyingRemote=false}
    this.callbacks.onChange(next);
    this.emitUiState();
  }

  private replaceSharedText(next:string,origin:unknown):void{
    const text=this.collaboration.ytext,before=text.toString();
    if(before===next)return;
    let start=0;
    while(start<before.length&&start<next.length&&before[start]===next[start])start+=1;
    let suffix=0;
    while(suffix<before.length-start&&suffix<next.length-start&&before[before.length-suffix-1]===next[next.length-suffix-1])suffix+=1;
    const deleteCount=before.length-start-suffix;
    const insert=next.slice(start,next.length-suffix);
    text.doc?.transact(()=>{
      if(deleteCount)text.delete(start,deleteCount);
      if(insert)text.insert(start,insert);
    },origin);
  }

  private createKeymap():Record<string,Command>{
    return{
      'Mod-b':()=>this.runCommand('bold'),
      'Mod-i':()=>this.runCommand('italic'),
      'Mod-e':()=>this.runCommand('code'),
      'Mod-k':()=>{this.openLinkEditor();return true},
      'Shift-Mod-7':()=>this.runCommand('ordered-list'),
      'Shift-Mod-8':()=>this.runCommand('bullet-list'),
      'Shift-Mod-v':()=>{
        this.forcePlainPaste=true;
        window.setTimeout(()=>{this.forcePlainPaste=false},0);
        return false;
      },
      'Mod-z':(state,dispatch)=>{
        if(this.markdownInputRules?.undo(state,dispatch))return true;
        this.markdownInputRules?.discardRedo();
        this.collaboration.undoManager.undo();
        return true;
      },
      'Shift-Mod-z':(state,dispatch)=>{
        if(this.markdownInputRules?.redo(state,dispatch))return true;
        this.collaboration.undoManager.redo();
        return true;
      },
      'Mod-y':(state,dispatch)=>{
        if(this.markdownInputRules?.redo(state,dispatch))return true;
        this.collaboration.undoManager.redo();
        return true;
      },
      Enter:()=>this.moveTableCellDown()||this.moveOutOfTrailingTable(),
      ArrowDown:()=>this.moveOutOfTrailingTable(),
      Tab:()=>this.moveTableCell(1),
      'Shift-Tab':()=>this.moveTableCell(-1),
    };
  }

  private runCommand(command:RichToolbarCommand):boolean{this.execute(command);return true}

  private handleTextInput(view:EditorView,from:number,to:number,text:string):boolean{
    if(this.readOnly||text!=='/'||from!==to)return false;
    const resolved=view.state.doc.resolve(from);
    if(!resolved.parent.isTextblock||resolved.parent.textContent.trim())return false;
    const rect=view.coordsAtPos(from),hostRect=view.dom.getBoundingClientRect();
    this.callbacks.onOpenBlockMenu({left:rect.left-hostRect.left,top:rect.bottom-hostRect.top+8});
    return true;
  }

  private handlePaste(view:EditorView,event:ClipboardEvent):boolean{
    if(this.readOnly)return true;
    const plainText=this.pastePolicy.textFrom(event.clipboardData);
    event.preventDefault();
    if(this.forcePlainPaste){
      this.forcePlainPaste=false;
      if(plainText)this.pasteText(plainText);
      return true;
    }
    this.forcePlainPaste=false;
    if(!view.state.selection.empty&&this.pastePolicy.isUrl(plainText)){
      this.applyLink(plainText,'');
      return true;
    }
    const richSlice=this.pastePolicy.sliceFromHtml(this.pastePolicy.htmlFrom(event.clipboardData),view.state.schema);
    if(richSlice){
      this.engine.markDirty(view.state.selection.from,view.state.selection.to);
      view.dispatch(view.state.tr.replaceSelection(richSlice).scrollIntoView());
      view.focus();
      return true;
    }
    const markdownSlice=this.pastePolicy.sliceFromMarkdown(plainText,view.state.schema);
    if(markdownSlice){
      this.engine.markDirty(view.state.selection.from,view.state.selection.to);
      view.dispatch(view.state.tr.replaceSelection(markdownSlice).scrollIntoView());
      view.focus();
      return true;
    }
    if(plainText)this.pasteText(plainText);
    return true;
  }

  private handleClick(view:EditorView,event:MouseEvent):boolean{
    const target=event.target;
    if(!(target instanceof Element))return false;
    const anchor=target.closest('a');
    if(!anchor||!view.dom.contains(anchor))return false;
    event.preventDefault();
    if(event.metaKey||event.ctrlKey||event.button!==0)return true;
    const position=view.posAtCoords({left:event.clientX,top:event.clientY})?.pos;
    if(position!==undefined)this.selectLinkAt(position);
    const host=view.dom.getBoundingClientRect(),rect=anchor.getBoundingClientRect();
    const resolved=position===undefined?undefined:view.state.doc.resolve(position);
    const link=resolved?.marks().find(mark=>mark.type===this.markType('link'));
    const href=String(link?.attrs.href??anchor.getAttribute('href')??'');
    this.callbacks.onLinkRequest({mode:'preview',href,label:anchor.textContent||'',left:rect.left-host.left,top:rect.bottom-host.top+8});
    return true;
  }

  private selectLinkAt(position:number):void{
    const view=this.view;
    if(!view)return;
    const link=this.markType('link');
    if(!link)return;
    let found:{from:number;to:number}|undefined;
    const start=Math.max(0,position-1),end=Math.min(view.state.doc.content.size,position+1);
    view.state.doc.nodesBetween(start,end,(node,nodePosition)=>{
      if(found||!node.isText||!link.isInSet(node.marks))return;
      found={from:nodePosition,to:nodePosition+node.nodeSize};
    });
    if(found)view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc,found.from,found.to)));
  }

  private openLinkEditor():void{
    const view=this.view;
    if(!view||this.readOnly)return;
    let state=view.state,selection=state.selection;
    if(selection.empty&&selection.$from.marks().some(mark=>mark.type===this.markType('link'))){
      this.selectLinkAt(selection.from);
      state=view.state;
      selection=state.selection;
    }
    const rect=view.coordsAtPos(selection.from),end=view.coordsAtPos(selection.to),host=view.dom.getBoundingClientRect();
    const selectionBox=this.selectionBox(selection.from,selection.to);
    const bubblePlacement=selection.empty?undefined:selectionBox?.placement;
    const viewport=this.visibleShellBounds(view,host);
    const belowBubbleOffset=bubblePlacement==='below'?46:0;
    const activeLink=selection.$from.marks().find(mark=>mark.type===this.markType('link'));
    this.callbacks.onLinkRequest({
      mode:activeLink?'edit':'create',
      href:String(activeLink?.attrs.href??''),
      label:selection.empty?'':state.doc.textBetween(selection.from,selection.to,'\n','\n'),
      left:rect.left-host.left,
      top:end.bottom-host.top+8+belowBubbleOffset,
      anchor:{selectionTop:rect.top,selectionBottom:end.bottom,bubblePlacement,visibleTop:selectionBox?.visibleTop??viewport.top,visibleBottom:selectionBox?.visibleBottom??viewport.bottom},
    });
  }

  private toggleMark(...names:string[]):void{
    const mark=this.markType(...names);
    if(!mark)return;
    this.engine.markDirty(this.view?.state.selection.from??0,this.view?.state.selection.to??0);
    toggleMark(mark)(this.view!.state,this.view!.dispatch,this.view!);
    this.view?.focus();
  }

  private markType(...names:string[]):MarkType|undefined{
    const marks=this.view?.state.schema.marks;
    if(!marks)return undefined;
    for(const name of names){if(marks[name])return marks[name]}
    return undefined;
  }

  private setHeading(level:number):void{
    const heading=this.nodeType('heading');
    if(!heading)return;
    this.engine.markDirty(this.view?.state.selection.from??0,this.view?.state.selection.to??0);
    setBlockType(heading,{level})(this.view!.state,this.view!.dispatch,this.view!);
    this.view?.focus();
  }

  private setTextBlock(...names:string[]):void{
    const type=this.nodeType(...names);
    if(!type)return;
    this.engine.markDirty(this.view?.state.selection.from??0,this.view?.state.selection.to??0);
    setBlockType(type)(this.view!.state,this.view!.dispatch,this.view!);
    this.view?.focus();
  }

  private toggleBlock(...names:string[]):void{
    const type=this.nodeType(...names),view=this.view;
    if(!type||!view)return;
    const selection=view.state.selection,range=selection.$from.blockRange(selection.$to);
    if(!range)return;
    let inside=false;
    for(let depth=range.depth;depth>0;depth--){if(range.$from.node(depth).type===type){inside=true;break}}
    this.engine.markDirty(range.start,range.end);
    if(inside){const target=liftTarget(range);if(target!==null)view.dispatch(view.state.tr.lift(range,target))}
    else wrapIn(type)(view.state,view.dispatch,view);
    view.focus();
  }

  private toggleList(...listNames:string[]):void{
    const view=this.view;
    if(!view)return;
    const listType=this.nodeType(...listNames),selection=view.state.selection,range=selection.$from.blockRange(selection.$to);
    if(!listType||!range)return;
    let inside=false;
    for(let depth=range.depth;depth>0;depth--){if(range.$from.node(depth).type===listType){inside=true;break}}
    this.engine.markDirty(range.start,range.end);
    if(inside){const target=liftTarget(range);if(target!==null)view.dispatch(view.state.tr.lift(range,target))}
    else{const wrapping=findWrapping(range,listType);if(wrapping)view.dispatch(view.state.tr.wrap(range,wrapping))}
    view.focus();
  }

  private toggleChecklist():void{
    const view=this.view,itemType=this.nodeType('listItem','list_item'),listType=this.nodeType('bulletList','bullet_list');
    if(!view||!itemType||!listType)return;
    const state=view.state,selection=state.selection,range=selection.$from.blockRange(selection.$to);
    if(!range)return;
    const items:Array<{position:number;node:ProseMirrorNode}>=[];
    state.doc.nodesBetween(range.start,range.end,(node,position)=>{
      if(node.type===itemType)items.push({position,node});
    });
    if(items.some(item=>typeof item.node.attrs.checked==='boolean')){
      liftListItem(itemType)(state,view.dispatch,view);
      view.focus();
      return;
    }
    if(items.length){
      const transaction=state.tr;
      for(const item of items)transaction.setNodeMarkup(item.position,itemType,{...item.node.attrs,checked:false,checkboxRange:null});
      view.dispatch(transaction);
      view.focus();
      return;
    }
    const listItems:ProseMirrorNode[]=[];
    for(let index=range.startIndex;index<range.endIndex;index++){
      const block=range.parent.child(index),attrs={...block.attrs};
      if('sourceRange'in attrs)attrs.sourceRange=null;
      if('prefix'in attrs)attrs.prefix='';
      if('trailing'in attrs)attrs.trailing='';
      if('trailingPlaceholder'in attrs)attrs.trailingPlaceholder=false;
      const cleanBlock=block.type.create(attrs,block.content,block.marks);
      listItems.push(itemType.create({marker:'-',sourceRange:null,checked:false,checkboxRange:null},cleanBlock));
    }
    if(!listItems.length)return;
    const list=listType.create({marker:'-',tight:true,sourceRange:null},Fragment.fromArray(listItems));
    const transaction=state.tr.replaceWith(range.start,range.end,list);
    const listPosition=transaction.mapping.map(range.start,-1);
    const selectedIndex=Math.max(0,Math.min(listItems.length-1,selection.$from.index(range.depth)-range.startIndex));
    const precedingSize=listItems.slice(0,selectedIndex).reduce((size,item)=>size+item.nodeSize,0);
    const target=listPosition+3+precedingSize+Math.min(selection.$from.parentOffset,listItems[selectedIndex]?.firstChild?.content.size??0);
    try{transaction.setSelection(TextSelection.near(transaction.doc.resolve(Math.min(target,transaction.doc.content.size)),1))}
    catch{/* The block is an atom and the inserted task remains selected. */}
    view.dispatch(transaction);
    view.focus();
  }

  private insertTable():void{
    const tableType=this.nodeType('table'),rowType=this.nodeType('tableRow','table_row'),cellType=this.nodeType('tableCell','table_cell'),headerType=this.nodeType('tableHeader','table_header');
    if(!tableType||!rowType||!cellType)return;
    const rows:ProseMirrorNode[]=[];
    for(let rowIndex=0;rowIndex<2;rowIndex++){
      const cells:ProseMirrorNode[]=[];
      for(let columnIndex=0;columnIndex<3;columnIndex++){
        const type=rowIndex===0&&headerType?headerType:cellType,cell=type.createAndFill();
        if(!cell)return;
        cells.push(cell);
      }
      const row=rowType.createAndFill(null,Fragment.fromArray(cells));
      if(!row)return;
      rows.push(row);
    }
    const table=tableType.createAndFill(null,Fragment.fromArray(rows));
    if(table)this.insertNodeValue(table);
  }

  private insertNodeType(...names:string[]):void{
    const type=this.nodeType(...names);
    if(!type)return;
    const node=type.createAndFill();
    if(node)this.insertNodeValue(node);
  }

  private insertNodeValue(node:ProseMirrorNode):void{
    const view=this.view;
    if(!view)return;
    const selectionFrom=view.state.selection.from;
    this.engine.markDirty(selectionFrom,view.state.selection.to);
    const transaction=view.state.tr.replaceSelectionWith(node).scrollIntoView();
    const insertionPosition=this.insertedNodePosition(node,transaction,selectionFrom);
    view.dispatch(transaction);
    const target=this.insertionSelectionPosition(node,insertionPosition,view.state.doc);
    if(target!==undefined){
      try{view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(Math.min(target,view.state.doc.content.size)),1)).scrollIntoView())}
      catch{/* Atomic blocks still leave the browser's selection at the insertion boundary. */}
    }
    view.focus();
  }

  private insertionSelectionPosition(inserted:ProseMirrorNode,position:number,document:ProseMirrorNode):number|undefined{
    if(inserted.isTextblock)return position+1;
    if(inserted.type.name==='table'){
      let firstCellContentPosition:number|undefined;
      inserted.descendants((child,offset)=>{
        if(firstCellContentPosition!==undefined)return false;
        if(this.isTableCellName(child.type.name.toLowerCase())){
          firstCellContentPosition=position+offset+2;
          return false;
        }
        return true;
      });
      if(firstCellContentPosition!==undefined)return firstCellContentPosition;
    }
    let firstTextblock:number|undefined;
    inserted.descendants((child,offset)=>{
      if(firstTextblock!==undefined)return false;
      if(child.isTextblock){firstTextblock=position+offset+2;return false}
      return true;
    });
    if(firstTextblock!==undefined)return firstTextblock;
    return Math.min(position+inserted.nodeSize,document.content.size);
  }

  private insertedNodePosition(inserted:ProseMirrorNode,transaction:Transaction,originalPosition:number):number{
    const mapped=transaction.mapping.map(originalPosition,-1);
    let bestPosition=mapped,bestDistance=Number.POSITIVE_INFINITY;
    transaction.doc.descendants((node,position)=>{
      if(node.type!==inserted.type||!node.eq(inserted))return;
      const distance=Math.min(Math.abs(position-mapped),Math.abs(position+node.nodeSize-mapped));
      if(distance<bestDistance){bestDistance=distance;bestPosition=position}
    });
    return bestPosition;
  }

  private nodeType(...names:string[]):NodeType|undefined{
    const nodes=this.schema?.nodes;
    if(!nodes)return undefined;
    for(const name of names){if(nodes[name])return nodes[name]}
    return undefined;
  }

  private moveTableCell(direction:-1|1):boolean{
    const view=this.view;
    if(!view)return false;
    const state=view.state,selection=state.selection;
    let tableDepth=-1,cellDepth=-1;
    for(let depth=selection.$from.depth;depth>0;depth--){
      const name=selection.$from.node(depth).type.name.toLowerCase();
      if(this.isTableCellName(name))cellDepth=depth;
      if(name==='table'){tableDepth=depth;break}
    }
    if(tableDepth<0||cellDepth<0)return false;
    const table=selection.$from.node(tableDepth),tableStart=selection.$from.before(tableDepth);
    const currentCellPos=selection.$from.before(cellDepth);
    const cells:Array<{position:number;node:ProseMirrorNode}>=[];
    table.descendants((node,position)=>{if(this.isTableCellName(node.type.name.toLowerCase()))cells.push({position:tableStart+1+position,node})});
    const currentIndex=cells.findIndex(cell=>cell.position===currentCellPos);
    const nextIndex=currentIndex+direction;
    if(nextIndex<0)return false;
    if(nextIndex>=cells.length){if(direction<0)return false;return this.appendTableRow(table,tableStart)}
    const next=cells[nextIndex];
    const innerOffset=next.node.firstChild?.isTextblock?2:1;
    const selectionPosition=Math.min(next.position+innerOffset,state.doc.content.size);
    view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(selectionPosition))).scrollIntoView());
    view.focus();
    return true;
  }

  private moveOutOfTrailingTable():boolean{
    const view=this.view;
    if(!view)return false;
    const state=view.state,selection=state.selection;
    let tableDepth=-1,cellDepth=-1;
    for(let depth=selection.$from.depth;depth>0;depth--){
      const name=selection.$from.node(depth).type.name.toLowerCase();
      if(this.isTableCellName(name))cellDepth=depth;
      if(name==='table'){tableDepth=depth;break}
    }
    if(tableDepth<0||cellDepth<0||selection.$from.parentOffset<selection.$from.parent.content.size)return false;
    const table=selection.$from.node(tableDepth),tablePosition=selection.$from.before(tableDepth);
    const currentCellPosition=selection.$from.before(cellDepth);
    let lastCellPosition=-1;
    table.descendants((node,position)=>{
      if(this.isTableCellName(node.type.name.toLowerCase()))lastCellPosition=tablePosition+1+position;
    });
    if(currentCellPosition!==lastCellPosition)return false;
    const paragraphPosition=tablePosition+table.nodeSize;
    const paragraph=state.doc.nodeAt(paragraphPosition);
    if(paragraph?.type.name!=='paragraph'||paragraph.attrs.trailingPlaceholder!==true)return false;
    view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(paragraphPosition+1),1)).scrollIntoView());
    view.focus();
    return true;
  }

  private isTableCellName(name:string):boolean{return name.includes('cell')||(name.includes('table')&&name.includes('header'))}

  private moveTableCellDown():boolean{
    const view=this.view;
    if(!view)return false;
    const state=view.state,{$from}=state.selection;
    let tableDepth=-1,rowDepth=-1,cellDepth=-1;
    for(let depth=$from.depth;depth>0;depth--){
      const name=$from.node(depth).type.name.toLowerCase();
      if(this.isTableCellName(name))cellDepth=depth;
      if(name.includes('row'))rowDepth=depth;
      if(name==='table'){tableDepth=depth;break}
    }
    if(tableDepth<0||rowDepth<0||cellDepth<0)return false;
    const table=$from.node(tableDepth),tablePosition=$from.before(tableDepth);
    const rowIndex=$from.index(tableDepth),columnIndex=$from.index(rowDepth);
    const nextRowIndex=rowIndex+1;
    if(nextRowIndex<table.childCount){
      const nextRow=table.child(nextRowIndex);
      const nextColumn=Math.min(columnIndex,nextRow.childCount-1);
      if(nextColumn>=0){
        let cellPosition=tablePosition+2;
        for(let index=0;index<nextRowIndex;index++)cellPosition+=table.child(index).nodeSize;
        for(let index=0;index<nextColumn;index++)cellPosition+=nextRow.child(index).nodeSize;
        const cell=nextRow.child(nextColumn);
        const innerOffset=cell.isTextblock?1+cell.content.size:cell.firstChild?.isTextblock?2+cell.firstChild.content.size:1;
        const selection=TextSelection.near(state.doc.resolve(Math.min(cellPosition+innerOffset,state.doc.content.size)),1);
        view.dispatch(state.tr.setSelection(selection).scrollIntoView());
        view.focus();
        return true;
      }
    }
    const afterTable=Math.min(tablePosition+table.nodeSize,state.doc.content.size);
    const selection=TextSelection.near(state.doc.resolve(afterTable),1);
    view.dispatch(state.tr.setSelection(selection).scrollIntoView());
    view.focus();
    return true;
  }

  private appendTableRow(table:ProseMirrorNode,tablePosition:number):boolean{
    const view=this.view,lastRow=table.lastChild;
    if(!view||!lastRow)return false;
    const cells:ProseMirrorNode[]=[];
    for(let index=0;index<lastRow.childCount;index++){
      const cell=lastRow.child(index).type.createAndFill();
      if(!cell)return false;
      cells.push(cell);
    }
    const row=lastRow.type.createAndFill(lastRow.attrs,Fragment.fromArray(cells),lastRow.marks);
    if(!row)return false;
    const position=tablePosition+1+table.content.size;
    this.engine.markDirty(position,position);
    view.dispatch(view.state.tr.insert(position,row));
    const firstCellPosition=position+1;
    view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(firstCellPosition+1),1)).scrollIntoView());
    view.focus();
    return true;
  }

  private createNodeViews():Record<string,NodeViewConstructor>{
    this.interactiveNodeViews.clear();
    const nodeViews:Record<string,NodeViewConstructor>={};
    const tableType=this.nodeType('table');
    if(tableType)nodeViews[tableType.name]=(node,view,getPos)=>{
      let nodeView:RichTableNodeView;
      nodeView=new RichTableNodeView(node,view,getPos as ()=>number|undefined,this.readOnly,(from,to)=>this.engine.markDirty(from,to),()=>this.interactiveNodeViews.delete(nodeView));
      this.interactiveNodeViews.add(nodeView);
      return nodeView;
    };
    for(const name of ['taskItem','task_item','taskListItem','task_list_item']){
      const type=this.nodeType(name);
      if(type)nodeViews[type.name]=(node,view,getPos)=>{
        let nodeView:RichTaskItemNodeView;
        nodeView=new RichTaskItemNodeView(node,view,getPos as ()=>number|undefined,this.readOnly,(from,to)=>this.engine.markDirty(from,to),()=>this.interactiveNodeViews.delete(nodeView));
        this.interactiveNodeViews.add(nodeView);
        return nodeView;
      };
    }
    const nodeNames=['paragraph','heading','blockquote','bulletList','orderedList','listItem','codeBlock','horizontalRule','tableRow','tableHeader','tableCell','hardBreak','image','htmlBlock','htmlInline','footnoteRef','footnoteDef','frontMatter','mathInline','mathBlock','refLink','rawUnknown'];
    for(const name of nodeNames){
      const type=this.nodeType(name);
      if(!type)continue;
      nodeViews[type.name]=(node,view,getPos)=>{
        if(type.name==='listItem'&&node.attrs.checked!==null&&node.attrs.checked!==undefined){
          let taskView:RichTaskItemNodeView;
          taskView=new RichTaskItemNodeView(node,view,getPos as ()=>number|undefined,this.readOnly,(from,to)=>this.engine.markDirty(from,to),()=>this.interactiveNodeViews.delete(taskView));
          this.interactiveNodeViews.add(taskView);
          return taskView;
        }
        let nodeView:RichMarkdownNodeView;
        nodeView=new RichMarkdownNodeView(node,view,getPos as ()=>number|undefined,()=>this.readOnly,range=>this.callbacks.onEditSourceRange(range),()=>this.interactiveNodeViews.delete(nodeView));
        this.interactiveNodeViews.add(nodeView);
        return nodeView;
      };
    }
    return nodeViews;
  }

  private emitUiState():void{
    const view=this.view;
    if(!view)return;
    const state=view.state,selection=state.selection,cursorMarks=state.storedMarks??selection.$from.marks();
    const hasMark=(...names:string[])=>selection.empty
      ? cursorMarks.some(mark=>names.includes(mark.type.name))
      : names.some(name=>{
        const markType=state.schema.marks[name];
        return Boolean(markType&&state.doc.rangeHasMark(selection.from,selection.to,markType));
      });
    let styleLabel='Normal text',activeBlock='';
    for(let depth=selection.$from.depth;depth>0;depth--){
      const node=selection.$from.node(depth),name=node.type.name;
      if(name==='heading'){styleLabel=`Heading ${node.attrs.level||1}`;activeBlock='heading';break}
      if(name==='blockquote'||name==='blockQuote'){activeBlock='quote';break}
      if(name==='codeBlock'||name==='code_block'){activeBlock='codeBlock';break}
      if(name==='listItem'&&typeof node.attrs.checked==='boolean'){activeBlock='checklist';break}
      if(name==='bulletList'||name==='bullet_list'){activeBlock='bulletList';break}
      if(name==='orderedList'||name==='ordered_list'){activeBlock='orderedList';break}
      if(name==='taskList'||name==='task_list'){activeBlock='checklist';break}
    }
    const textSelection = selection instanceof TextSelection && !selection.empty && this.selectedPlainText.trim().length > 0;
    const selectionBox=textSelection?this.selectionBox(selection.from,selection.to):null;
    const blockTop=this.blockTop();
    this.callbacks.onUiState({
      active:{bold:hasMark('strong'),italic:hasMark('em','emphasis'),strike:hasMark('strike','strikethrough'),code:hasMark('code','inlineCode'),link:hasMark('link'),bulletList:activeBlock==='bulletList',orderedList:activeBlock==='orderedList',checklist:activeBlock==='checklist',quote:activeBlock==='quote',codeBlock:activeBlock==='codeBlock'},
      styleLabel,
      selectedText:this.selectedPlainText,
      selectionBox,
      blockTop,
      canUndo:Boolean(this.collaboration.undoManager.undoStack.length),
      canRedo:Boolean(this.collaboration.undoManager.redoStack.length),
    });
  }

  private selectionBox(from:number,to:number):RichSelectionBox|null{
    const view=this.view;
    if(!view)return null;
    try{
      const start=view.coordsAtPos(from),end=view.coordsAtPos(to),host=view.dom.getBoundingClientRect();
      const viewport=this.visibleShellBounds(view,host);
      const placement=start.top-46>=viewport.top+8?'above':'below';
      const top=placement==='above'?start.top-host.top-46:end.bottom-host.top+8;
      return{left:(start.left+end.right)/2-host.left,top,placement,selectionTop:start.top,selectionBottom:end.bottom,visibleTop:viewport.top,visibleBottom:viewport.bottom};
    }catch{return null}
  }

  private visibleShellBounds(view:EditorView,host:DOMRect):{top:number;bottom:number}{
    const shellElement=view.dom.closest<HTMLElement>('.document-editor-shell');
    const shell=shellElement?.getBoundingClientRect();
    const toolbarBottom=shellElement?.querySelector<HTMLElement>('.editor-toolbar-host')?.getBoundingClientRect().bottom;
    const bottom=Math.min(window.innerHeight,shell?.bottom??window.innerHeight);
    const top=Math.min(bottom,Math.max(shell?.top??host.top,toolbarBottom??shell?.top??host.top));
    return{top,bottom};
  }

  private blockTop():number{
    const view=this.view;
    if(!view)return 0;
    const selection=view.state.selection.$from;
    if(selection.depth===0)return 0;
    const position=selection.before(selection.depth),element=view.nodeDOM(position);
    const host=view.dom.getBoundingClientRect();
    return element instanceof HTMLElement?element.getBoundingClientRect().top-host.top:0;
  }
}

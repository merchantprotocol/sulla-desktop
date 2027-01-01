<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="rich-markdown-editor" :class="{ 'link-open':linkOpen }" @contextmenu.stop @keydown.esc.stop="closePopups" @pointerdown.capture="handlePointerDown" @select.stop>
    <Teleport v-if="toolbarTarget" :to="toolbarTarget">
      <RichEditorToolbar
        :disabled="readOnly"
        :source-mode="sourceMode"
        :can-undo="uiState.canUndo"
        :can-redo="uiState.canRedo"
        :style-label="uiState.styleLabel"
        :active="uiState.active"
        @command="executeCommand"
        @toggle-source="toggleSource"
      />
    </Teleport>
    <div class="rich-agent-banner-slot"><slot name="agent-edit-banner" /></div>
    <div ref="canvas" class="rich-editor-canvas" :class="{'has-handle-gutter':!readOnly&&!sourceMode}" @pointermove="updateHoveredBlock" @pointerleave="clearHoveredBlock">
      <div ref="pmHost" v-show="!sourceMode" class="rich-prose-host" aria-label="Markdown document" @contextmenu.prevent="openContextMenu" />
      <div ref="tableOverflowCueLayer" class="rich-table-overflow-cue-layer" aria-hidden="true" />
      <TextEditingArea v-if="sourceMode" ref="sourceEditor" :key="sourceGeneration" :model-value="sourceValue" :read-only="readOnly" :live="activeBinding" markdown-source />
      <RichBlockInsertHandle v-if="!readOnly && !sourceMode" :top="hoveredBlockTop ?? uiState.blockTop" :visible="hoveredBlockTop!==null || blockMenuOpen" @pointer-enter="blockHandleHover.pointerEnteredHandle()" @pointer-leave="blockHandleHover.pointerLeftHandle()" @insert="openBlockMenuAtHandle" />
      <RichBlockMenu v-if="!sourceMode" ref="blockMenu" :open="blockMenuOpen" :initial-query="blockMenuInitialQuery" :style="{left:`${blockMenuPoint.left}px`,top:`${blockMenuPoint.top}px`}" @insert="insertMenuItem" @close="closeBlockMenu" />
      <RichSelectionToolbar
        :visible="Boolean(uiState.selectionBox) && !sourceMode && !blockMenuOpen"
        :left="uiState.selectionBox?.left ?? 0"
        :top="uiState.selectionBox?.top ?? 0"
        :disabled="readOnly"
        :active="selectionToolbarActive"
        @command="executeCommand"
      />
      <RichLinkPopover
        :open="linkOpen"
        :mode="linkRequest.mode"
        :href="linkRequest.href"
        :link-title="linkRequest.label"
        :show-label="linkRequest.mode==='create'&&!linkRequest.label"
        :candidates="linkCandidates"
        :style="{left:`${linkPosition.left}px`,top:linkPosition.top===null?'auto':`${linkPosition.top}px`,bottom:linkPosition.bottom===null?'auto':`${linkPosition.bottom}px`,maxHeight:`${linkPosition.maxHeight}px` }"
        @close="closeLink"
        @open="openLinkedTarget"
        @remove="removeLink"
        @apply="applyLink"
        @update-label="updateLinkLabel"
      />
      <div v-if="contextMenuOpen" class="rich-context-menu" role="menu" aria-label="Document actions" :style="{left:`${contextMenuPoint.left}px`,top:`${contextMenuPoint.top}px`}" @contextmenu.prevent.stop>
        <button type="button" role="menuitem" :disabled="readOnly || !uiState.selectedText" @mousedown.prevent @click="runContextCommand('cut')">Cut <kbd>⌘X</kbd></button>
        <button type="button" role="menuitem" :disabled="!uiState.selectedText" @mousedown.prevent @click="runContextCommand('copy')">Copy <kbd>⌘C</kbd></button>
        <button type="button" role="menuitem" :disabled="readOnly" @mousedown.prevent @click="runContextCommand('paste')">Paste <kbd>⌘V</kbd></button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import type { EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { Decoration, DecorationSet } from 'prosemirror-view';
import type { FilesItem } from '../types';
import type { EditorCollaboration } from './codeMirror';
import { DocumentLineEndings, type DocumentLineEndingInfo } from './DocumentLineEndings';
import TextEditingArea from './TextEditingArea.vue';
import { RichDocumentEngine } from './rich/engine/RichDocumentEngine';
import { RichMarkdownSchemaFactory } from './rich/ui/RichMarkdownSchemaFactory';
import RichBlockMenu from './rich/ui/RichBlockMenu.vue';
import type { RichBlockMenuItem } from './rich/ui/RichBlockMenuModel';
import RichBlockInsertHandle from './rich/ui/RichBlockInsertHandle.vue';
import { RichBlockHandleHoverController } from './rich/ui/RichBlockHandleHoverController';
import RichEditorToolbar from './rich/ui/RichEditorToolbar.vue';
import type { RichToolbarCommand } from './rich/ui/RichEditorActions';
import { RichFileLinkCandidateFactory } from './rich/ui/RichFileLinkCandidateFactory';
import RichLinkPopover from './rich/ui/RichLinkPopover.vue';
import type { RichLinkCandidate } from './rich/ui/RichLinkPopoverModel';
import { RichLocalCollaboration } from './rich/ui/RichLocalCollaboration';
import { LinkTargetPolicy } from './rich/ui/LinkTargetPolicy';
import { RichDocumentSession, type RichDocumentSessionCallbacks, type RichEditorUiState, type RichLinkRequest } from './rich/ui/RichDocumentSession';
import RichSelectionToolbar from './rich/ui/RichSelectionToolbar.vue';

class RichTableOverflowCueController {
  private host:HTMLElement | undefined;
  private layer:HTMLElement | undefined;
  private mutationObserver:MutationObserver | undefined;
  private resizeObserver:ResizeObserver | undefined;
  private readonly cues=new Map<HTMLElement,HTMLDivElement>();
  private readonly observed=new Set<Element>();

  attach(host:HTMLElement,layer:HTMLElement | undefined):void {
    this.dispose();
    if(!layer)return;
    this.host=host;
    this.layer=layer;
    host.addEventListener('scroll',this.handleScroll,true);
    this.mutationObserver=new MutationObserver(records=>{
      if(records.some(record=>this.tableStructureChanged(record)))this.refresh();
    });
    this.mutationObserver.observe(host,{childList:true,subtree:true});
    if(typeof ResizeObserver!=='undefined')this.resizeObserver=new ResizeObserver(()=>this.refresh());
    this.refresh();
  }

  dispose():void {
    this.host?.removeEventListener('scroll',this.handleScroll,true);
    this.mutationObserver?.disconnect();
    this.resizeObserver?.disconnect();
    for(const cue of this.cues.values())cue.remove();
    this.cues.clear();
    this.observed.clear();
    this.host=undefined;
    this.layer=undefined;
    this.mutationObserver=undefined;
    this.resizeObserver=undefined;
  }

  private readonly handleScroll=(event:Event):void=>{
    const target=event.target;
    if(!(target instanceof Element))return;
    const wrapper=target.closest<HTMLElement>('.rich-table-wrap');
    if(wrapper&&this.host?.contains(wrapper))this.refresh();
  };

  private tableStructureChanged(record:MutationRecord):boolean {
    for(const node of [...record.addedNodes,...record.removedNodes]){
      if(!(node instanceof Element))continue;
      if(node.matches('.rich-table-wrap,.rich-table')||node.querySelector('.rich-table-wrap,.rich-table'))return true;
    }
    return false;
  }

  private refresh():void {
    const host=this.host,layer=this.layer;
    if(!host||!layer)return;
    const wrappers=new Set(Array.from(host.querySelectorAll<HTMLElement>('.rich-table-wrap')));
    const nextObserved=new Set<Element>([host,layer]);
    const layerBounds=layer.getBoundingClientRect();

    for(const wrapper of wrappers){
      const table=wrapper.querySelector<HTMLElement>('.rich-table');
      if(!table)continue;
      nextObserved.add(wrapper);
      nextObserved.add(table);
      let cue=this.cues.get(wrapper);
      if(!cue){
        cue=document.createElement('div');
        cue.className='rich-table-overflow-cue';
        cue.setAttribute('aria-hidden','true');
        layer.append(cue);
        this.cues.set(wrapper,cue);
      }

      const overflowing=wrapper.scrollWidth>wrapper.clientWidth+1;
      const atEnd=wrapper.scrollLeft+wrapper.clientWidth>=wrapper.scrollWidth-1;
      cue.hidden=!overflowing||atEnd;
      if(!cue.hidden){
        const wrapperBounds=wrapper.getBoundingClientRect();
        const tableBounds=table.getBoundingClientRect();
        cue.style.left=`${wrapperBounds.right-layerBounds.left-18}px`;
        cue.style.top=`${tableBounds.top-layerBounds.top}px`;
        cue.style.height=`${tableBounds.height}px`;
      }
    }

    for(const [wrapper,cue] of this.cues){
      if(wrappers.has(wrapper))continue;
      cue.remove();
      this.cues.delete(wrapper);
    }
    for(const element of this.observed){
      if(nextObserved.has(element))continue;
      this.resizeObserver?.unobserve(element);
      this.observed.delete(element);
    }
    for(const element of nextObserved){
      if(this.observed.has(element))continue;
      this.resizeObserver?.observe(element);
      this.observed.add(element);
    }
  }
}

class RichQuoteAttributionDecorations{
  private readonly attributionPattern=/(?:^|[\s.!?])((?:[—–-]\s*)?(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}\b[^.!?]*(?:[.!?])?)$/i;

  create(state:EditorState,preserveSelection=false):DecorationSet{
    const decorations:Decoration[]=[];
    if(preserveSelection&&!state.selection.empty){
      decorations.push(Decoration.inline(state.selection.from,state.selection.to,{class:'rich-link-selection'}));
    }
    state.doc.descendants((node,position,parent)=>{
      if(node.type.name!=='paragraph'||parent?.type.name!=='blockquote')return;
      const text=node.textBetween(0,node.content.size,'','\n'),match=this.attributionPattern.exec(text);
      if(!match||!match[1])return;
      const from=position+1+match.index+match[0].lastIndexOf(match[1]);
      const to=position+1+node.content.size;
      if(from<to)decorations.push(Decoration.inline(from,to,{class:'rich-quote-attribution'}));
    });
    return DecorationSet.create(state.doc,decorations);
  }
}

const props=withDefaults(defineProps<{
  modelValue:string;
  readOnly:boolean;
  toolbarTarget?:HTMLElement|null;
  live?:EditorCollaboration|null;
  filePath?:string;
  files?:FilesItem[];
  onNavigate?:(href:string)=>void;
  onOpenExternal?:(href:string)=>void;
}>(),{live:null,filePath:'',files:()=>[]});
const emit=defineEmits<{ 'update:modelValue':[value:string] }>();
const canvas=ref<HTMLElement>(),pmHost=ref<HTMLElement>(),tableOverflowCueLayer=ref<HTMLElement>();
const sourceMode=ref(false),sourceValue=ref(props.modelValue),sourceGeneration=ref(0);
const sourceEditor=ref<{selectRange(from:number,to:number):void}>();
const activeBinding=shallowRef<EditorCollaboration|null>(null);
const blockMenuOpen=ref(false),blockMenuPoint=ref({left:8,top:8}),blockMenuInitialQuery=ref(''),blockMenuAnchorTop=ref<number|null>(null);
const hoveredBlockTop=ref<number|null>(null);
const blockHandleHover=new RichBlockHandleHoverController(top=>{hoveredBlockTop.value=top});
const blockMenu=ref<{queryText():string}|undefined>();
const commitBlockMenuQuery=ref(false);
const contextMenuOpen=ref(false),contextMenuPoint=ref({left:8,top:8});
const linkOpen=ref(false),linkPosition=ref<RichLinkPopoverPlacement>({left:8,top:8,bottom:null,maxHeight:420}),pendingImage=ref(false);
const documentLineEndings=new DocumentLineEndings(),linkTargets=new LinkTargetPolicy();
let lineEndingInfo:DocumentLineEndingInfo=documentLineEndings.inspect(props.modelValue);
const linkRequest=ref<RichLinkRequest>({mode:'create',href:'',label:'',left:8,top:8});
const uiState=ref<RichEditorUiState>({active:{},styleLabel:'Normal text',selectedText:'',selectionBox:null,blockTop:0,canUndo:false,canRedo:false});
const selectionToolbarActive=computed(()=>({...uiState.value.active,link:linkOpen.value||uiState.value.active.link}));
const candidateFactory=new RichFileLinkCandidateFactory();
const linkCandidates=computed<readonly RichLinkCandidate[]>(()=>candidateFactory.create(props.filePath,props.files));
const quoteAttributions=new RichQuoteAttributionDecorations();
class RichHiddenTitleGuard{
  // The shell shows the document's leading H1 as the paper title and hides it in the editor body.
  // Keep the caret and Backspace out of that hidden heading so body text never merges into the title.
  handleKeyDown(view:EditorView,event:KeyboardEvent):boolean{
    if(!['Backspace','ArrowUp','ArrowLeft'].includes(event.key)||event.shiftKey||event.altKey||event.metaKey||event.ctrlKey)return false;
    if(!view.dom.closest('.has-markdown-heading'))return false;
    const titleIndex=this.hiddenTitleIndex(view.state);
    if(titleIndex===undefined)return false;
    const {selection}=view.state;
    if(!selection.empty)return false;
    const $from=selection.$from;
    if($from.index(0)!==titleIndex+1)return false;
    const firstTextblock=$from.start()-$from.start(1)===$from.depth-1;
    if(!firstTextblock)return false;
    if(event.key==='ArrowUp')return view.endOfTextblock('up');
    if(event.key==='ArrowLeft')return $from.parentOffset===0;
    return $from.parentOffset===0&&$from.depth===1;
  }

  private hiddenTitleIndex(state:EditorState):number|undefined{
    for(let index=0;index<state.doc.childCount;index+=1){
      const child=state.doc.child(index);
      if(child.type.name==='frontMatter')continue;
      return child.type.name==='heading'&&Number(child.attrs.level)===1?index:undefined;
    }
    return undefined;
  }
}

const hiddenTitleGuard=new RichHiddenTitleGuard();

let localCollaboration:RichLocalCollaboration|undefined;
let session:RichDocumentSession|undefined;
const tableOverflowCues=new RichTableOverflowCueController();

function resolveCollaboration():EditorCollaboration{
  if(props.live){localCollaboration?.destroy();localCollaboration=undefined;return props.live}
  if(!localCollaboration)localCollaboration=new RichLocalCollaboration(sourceValue.value);
  return localCollaboration.binding;
}

interface RichLinkPopoverPlacement{left:number;top:number|null;bottom:number|null;maxHeight:number}

class RichLinkPopoverPositioner{
  constructor(
    private readonly getCanvas:()=>HTMLElement|undefined,
    private readonly getHost:()=>HTMLElement|undefined,
  ){}

  offset():{left:number;top:number}{
    const host=this.getHost(),canvas=this.getCanvas();
    if(!host||!canvas)return{left:0,top:0};
    const hostBounds=host.getBoundingClientRect(),canvasBounds=canvas.getBoundingClientRect();
    return{left:hostBounds.left-canvasBounds.left,top:hostBounds.top-canvasBounds.top};
  }

  locate(left:number,top:number,width=300,minimumViewportTop?:number):{left:number;top:number}{
    const offset=this.offset(),canvas=this.getCanvas(),bounds=canvas?.getBoundingClientRect();
    const maxLeft=Math.max(8,(bounds?.width??width)-width-8);
    const minTop=minimumViewportTop===undefined?8:minimumViewportTop+8-(bounds?.top??0);
    return{left:Math.max(8,Math.min(maxLeft,left+offset.left)),top:Math.max(minTop,top+offset.top)};
  }

  place(request:RichLinkRequest,width=340):RichLinkPopoverPlacement{
    const anchor=request.anchor,position=this.locate(request.left,request.top,width,anchor?.visibleTop),canvas=this.getCanvas();
    const shell=canvas?.closest<HTMLElement>('.document-editor-shell');
    const canvasTop=canvas?.getBoundingClientRect().top??0;
    const viewportBottom=anchor?.visibleBottom??Math.min(window.innerHeight,shell?.getBoundingClientRect().bottom??window.innerHeight);
    const availableBelow=Math.max(0,viewportBottom-canvasTop-position.top-8);
    if(!anchor||availableBelow>=160)return{...position,bottom:null,maxHeight:Math.min(420,availableBelow)};

    const editorBottom=(anchor.bubblePlacement==='above'?anchor.selectionTop-46:anchor.selectionTop)-8;
    const availableAbove=Math.max(0,editorBottom-anchor.visibleTop-8);
    const maxHeight=Math.min(420,availableAbove);
    const hostTop=this.getHost()?.getBoundingClientRect().top??canvasTop;
    const left=this.locate(request.left,editorBottom-maxHeight-hostTop,width,anchor.visibleTop).left;
    // Anchor by the bottom edge so a short result list still ends 8px above the bubble/selection.
    const canvasBottom=canvas?.getBoundingClientRect().bottom??editorBottom;
    return{left,top:null,bottom:canvasBottom-editorBottom,maxHeight};
  }
}

const linkPopoverPositioner=new RichLinkPopoverPositioner(()=>canvas.value,()=>session?.editorView?.dom);

function onUiState(state:RichEditorUiState):void{
  const offset=linkPopoverPositioner.offset();
  uiState.value={...state,blockTop:state.blockTop+offset.top,selectionBox:state.selectionBox?{...state.selectionBox,...linkPopoverPositioner.locate(state.selectionBox.left-100,state.selectionBox.top,220,state.selectionBox.visibleTop)}:null};
}

function onLinkRequest(request:RichLinkRequest):void{
  linkRequest.value=request;
  linkPosition.value=linkPopoverPositioner.place(request,340);
  linkOpen.value=true;
  blockMenuOpen.value=false;
}

function onInsertImage():void{
  pendingImage.value=true;
  onLinkRequest({mode:'create',href:'',label:'',left:8,top:8});
}

function createSession():void{
  if(!pmHost.value)return;
  tableOverflowCues.dispose();
  session?.destroy();
  const binding=resolveCollaboration();
  activeBinding.value=binding;
  const callbacks:RichDocumentSessionCallbacks={
    onChange(source){const value=localCollaboration?.toSource(source)??documentLineEndings.toSource(source,lineEndingInfo);sourceValue.value=value;emit('update:modelValue',value)},
    onUiState,
    onOpenBlockMenu(point){blockMenuPoint.value=linkPopoverPositioner.locate(point.left,point.top);blockMenuInitialQuery.value='/';commitBlockMenuQuery.value=true;blockMenuAnchorTop.value=uiState.value.blockTop;blockMenuOpen.value=true;linkOpen.value=false},
    onCloseBlockMenu(){blockMenuOpen.value=false},
    onLinkRequest,
    onInsertImage,
    onEditSourceRange:editSourceRange,
  };
  session=new RichDocumentSession(new RichDocumentEngine(new RichMarkdownSchemaFactory().create()),binding,sourceValue.value,props.readOnly,callbacks);
  session.mount(pmHost.value);
  tableOverflowCues.attach(pmHost.value,tableOverflowCueLayer.value);
  refreshEditorDecorations();
}

function refreshEditorDecorations():void{
  session?.editorView?.setProps({decorations:state=>quoteAttributions.create(state,linkOpen.value),handleKeyDown:(view,event)=>hiddenTitleGuard.handleKeyDown(view,event)});
}

watch(()=>props.modelValue,value=>{if(value!==sourceValue.value)lineEndingInfo=documentLineEndings.inspect(value);sourceValue.value=value;if(!props.live)session?.syncExternalSource(localCollaboration?.toEditor(value)??value)});
watch(()=>props.live,async()=>{await nextTick();sourceGeneration.value+=1;createSession()});
watch(()=>props.readOnly,value=>{session?.setReadOnly(value);if(value)blockHandleHover.clear()});
watch(blockMenuOpen,open=>{blockHandleHover.setMenuOpen(open,open?blockMenuAnchorTop.value:undefined);if(!open)blockMenuAnchorTop.value=null},{flush:'sync'});
watch(linkOpen,refreshEditorDecorations);
watch(()=>props.files,()=>undefined);
onMounted(()=>{blockHandleHover.attachDocument(document,()=>canvas.value);createSession()});
onBeforeUnmount(()=>{tableOverflowCues.dispose();session?.destroy();localCollaboration?.destroy();blockHandleHover.dispose()});

function executeCommand(command:RichToolbarCommand):void{
  if(command==='image'){session?.execute(command);return}
  session?.execute(command);
  if(command==='link')blockMenuOpen.value=false;
}

function insertMenuItem(item:RichBlockMenuItem):void{
  blockMenuOpen.value=false;
  commitBlockMenuQuery.value=false;
  session?.execute(item.command);
}

function openBlockMenuAtHandle():void{
  const anchorTop=blockHandleHover.blockTop??uiState.value.blockTop;
  blockMenuPoint.value=linkPopoverPositioner.locate(8,anchorTop+28);
  blockMenuAnchorTop.value=anchorTop;
  blockMenuInitialQuery.value='';
  commitBlockMenuQuery.value=false;
  blockMenuOpen.value=true;
  linkOpen.value=false;
}

function closeBlockMenu(query=''):void{
  if(commitBlockMenuQuery.value&&query)session?.insertTextAtSelection(query);
  blockMenuOpen.value=false;
  commitBlockMenuQuery.value=false;
}

function updateHoveredBlock(event:PointerEvent):void{
  blockHandleHover.pointerMoved(event,canvas.value,pmHost.value);
}

function clearHoveredBlock(event:PointerEvent):void{
  blockHandleHover.pointerLeftCanvas(event,canvas.value);
}

function handlePointerDown(event:PointerEvent):void{
  const target=event.target;
  if(!(target instanceof Element))return;
  if(!target.closest('.rich-link-popover'))linkOpen.value=false;
  if(!target.closest('.rich-block-menu'))closeBlockMenu(blockMenu.value?.queryText()??'');
  if(!target.closest('.rich-context-menu'))contextMenuOpen.value=false;
  blockHandleHover.pointerDown(event,canvas.value,pmHost.value);
}

function toggleSource():void{
  session?.flushDeferredSource();
  sourceMode.value=!sourceMode.value;
  closePopups();
  if(sourceMode.value)blockHandleHover.clear();
  if(sourceMode.value){sourceGeneration.value+=1;void nextTick(()=>sourceEditor.value?.selectRange(0,0))}
}

function closePopups():void{closeBlockMenu(blockMenu.value?.queryText()??'');linkOpen.value=false;contextMenuOpen.value=false}
function closeLink():void{linkOpen.value=false;pendingImage.value=false}
function updateLinkLabel(label:string):void{linkRequest.value={...linkRequest.value,label}}

function updateDocumentTitle(title:string):void{
  const view=session?.editorView;
  if(!view)return;
  let headingPosition:number|undefined;
  view.state.doc.descendants((node,position)=>{
    if(node.type.name==='heading'&&Number(node.attrs.level)===1){headingPosition=position;return false}
    return headingPosition===undefined;
  });
  if(headingPosition===undefined)return;
  const heading=view.state.doc.nodeAt(headingPosition);
  if(!heading)return;
  const start=headingPosition+1,end=headingPosition+heading.nodeSize-1;
  view.dispatch(view.state.tr.insertText(title.replace(/\s+/g,' ').trim(),start,end));
}

function editSourceRange(range:RichSourceRange):void{
  const currentRange=session?.resolveCurrentSourceRange(range)??range;
  session?.flushDeferredSource();
  sourceMode.value=true;
  sourceGeneration.value+=1;
  closePopups();
  void nextTick(()=>sourceEditor.value?.selectRange(currentRange.from,currentRange.to));
}

function openContextMenu(event:MouseEvent):void{
  const bounds=canvas.value?.getBoundingClientRect();
  if(!bounds)return;
  session?.selectAtCoordinates(event.clientX,event.clientY);
  const width=180,height=124;
  contextMenuPoint.value={left:Math.max(8,Math.min(event.clientX-bounds.left,bounds.width-width-8)),top:Math.max(8,Math.min(event.clientY-bounds.top,bounds.height-height-8))};
  contextMenuOpen.value=true;
  blockMenuOpen.value=false;
  linkOpen.value=false;
}

async function runContextCommand(command:'cut'|'copy'|'paste'):Promise<void>{
  contextMenuOpen.value=false;
  const editor=session;
  if(!editor)return;
  try{
    if(command==='paste'){
      const text=await navigator.clipboard?.readText();
      if(text!==undefined)editor.pasteText(text);
      return;
    }
    const text=editor.selectedPlainText;
    if(!text)return;
    if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(text);
    else document.execCommand('copy');
    if(command==='cut')editor.deleteSelection();
  }catch{
    if(command==='copy')document.execCommand('copy');
  }
}

function applyLink(value:{href:string;label:string}):void{
  if(pendingImage.value)session?.insertImage(value.href,value.label);
  else session?.applyLink(value.href,value.label);
  closeLink();
}

function removeLink():void{session?.removeLink();closeLink()}

function openLinkedTarget(href:string):void{
  const target=linkTargets.normalize(href);
  if(!target){closeLink();return}
  if(linkTargets.isExternal(target))props.onOpenExternal?.(target);
  else if(!target.startsWith('#'))props.onNavigate?.(target);
  closeLink();
}

function addProperty():void{
  if(props.readOnly||!session)return;
  const source=session.currentSource;
  const eol='\n';
  const match=/^---\n[\s\S]*?\n---(?:\n|$)/.exec(source);
  let next:string;
  if(match){const close=match[0].lastIndexOf(`${eol}---`),from=close+eol.length;next=source.slice(0,from)+`property: value${eol}`+source.slice(from)}
  else next=`---${eol}property: value${eol}---${eol}${source}`;
  session.replaceSourceText(next);
  sourceMode.value=true;
  sourceGeneration.value+=1;
}

function revealProperties():void{
  const range=session?.sourceRangeForNodeType('frontMatter');
  if(range)editSourceRange(range);
  else{sourceMode.value=true;sourceGeneration.value+=1;closePopups()}
}

defineExpose({addProperty,revealProperties,updateDocumentTitle,sourceMode});
</script>

<style scoped>
.rich-markdown-editor{min-width:0;color:var(--editor-text,var(--text-primary));font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,"Segoe UI",sans-serif}
.rich-agent-banner-slot:empty{display:none}.rich-agent-banner-slot{min-height:0}
.rich-editor-canvas{position:relative;min-width:0;padding:0 0 20px}
.rich-prose-host{min-height:420px;outline:none}
.rich-prose-host :deep(.ProseMirror){min-height:420px;outline:none;caret-color:var(--accent-primary-hover,var(--accent-primary));color:var(--editor-text,var(--text-primary));font:400 15.5px/1.65 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,"Segoe UI",sans-serif;overflow-wrap:anywhere}
.rich-prose-host :deep(.ProseMirror p){margin:0 0 12px}.rich-prose-host :deep(.ProseMirror h1){margin:30px 0 10px;font-size:30px;line-height:1.25;letter-spacing:-.01em}.rich-prose-host :deep(.ProseMirror h2){margin:28px 0 8px;font-size:23px;font-weight:650;line-height:1.3;letter-spacing:-.01em}.rich-prose-host :deep(.ProseMirror h3){margin:22px 0 6px;font-size:18px;line-height:1.35}.rich-prose-host :deep(.ProseMirror h4),.rich-prose-host :deep(.ProseMirror h5),.rich-prose-host :deep(.ProseMirror h6){margin:18px 0 6px;font-size:15px;line-height:1.4}
.rich-prose-host :deep(.ProseMirror a){color:var(--text-link,var(--accent-primary-hover));text-decoration:underline;text-decoration-color:color-mix(in srgb,var(--text-link,var(--accent-primary-hover)) 40%,transparent);text-underline-offset:3px;cursor:pointer}.rich-prose-host :deep(.ProseMirror code){padding:1px 5px;border:1px solid var(--editor-line,var(--border-default));border-radius:5px;background:var(--bg-surface-alt);font:400 .86em/1.5 var(--font-mono,ui-monospace,monospace)}.rich-prose-host :deep(.ProseMirror pre){overflow:auto;padding:12px 14px;border:1px solid var(--editor-line,var(--border-default));border-radius:9px;background:var(--bg-surface-alt);font:400 13px/1.55 var(--font-mono,ui-monospace,monospace)}
.rich-prose-host :deep(.ProseMirror blockquote){margin:16px 0;padding:2px 0 2px 16px;border-left:3px solid var(--border-strong,#cbd5e1);color:var(--editor-muted,var(--text-secondary))}.rich-prose-host :deep(.ProseMirror blockquote p){margin:0}.rich-prose-host :deep(.ProseMirror blockquote p+p){margin-top:4px;color:var(--editor-dim,var(--text-muted));font-size:12px;line-height:1.5}.rich-prose-host :deep(.ProseMirror ul),.rich-prose-host :deep(.ProseMirror ol){margin:0 0 12px;padding-left:24px}.rich-prose-host :deep(.ProseMirror li){margin:3px 0;line-height:1.85}.rich-prose-host :deep(.ProseMirror li::marker){color:var(--editor-dim,var(--text-muted))}.rich-prose-host :deep(.ProseMirror hr){margin:18px 0;border:0;border-top:1px solid var(--editor-line,var(--border-default))}
.rich-prose-host :deep(.rich-task-item){display:flex;align-items:flex-start;gap:10px;list-style:none;margin:1.5px 0 1.5px -24px;line-height:1.65}.rich-prose-host :deep(.rich-task-checkbox){display:grid;place-items:center;flex:none;width:17px;height:17px;margin-top:4px;padding:0;border:1.5px solid var(--border-strong,#cbd5e1);border-radius:5px;background:var(--editor-card,var(--bg-surface));color:#fff;font-size:12px;line-height:1;cursor:pointer}.rich-prose-host :deep(.rich-task-checkbox.checked){border-color:var(--editor-accent,var(--accent-primary));background:var(--editor-accent,var(--accent-primary))}.rich-prose-host :deep(.rich-task-item.done .rich-task-content){color:var(--editor-dim,var(--text-muted));text-decoration:line-through;text-decoration-color:var(--border-strong,#cbd5e1)}.rich-prose-host :deep(.rich-task-content){flex:1;min-width:0}.rich-prose-host :deep(.rich-task-content>p){margin:0}
.rich-prose-host :deep(.ProseMirror li){margin:1.5px 0;line-height:1.65}.rich-prose-host :deep(.ProseMirror li>p){margin:0}
.rich-prose-host :deep(.ProseMirror li.rich-task-item){margin-left:-24px}
.rich-prose-host :deep(.rich-table-wrap){position:relative;overflow-x:auto;margin:14px -26px 18px -26px;padding:56px 26px 58px 26px}.rich-prose-host :deep(.rich-table-controls-host){opacity:0;visibility:hidden;pointer-events:none;transition:opacity 120ms ease,visibility 120ms ease}.rich-prose-host :deep(.rich-table-wrap:hover .rich-table-controls-host),.rich-prose-host :deep(.rich-table-wrap:focus-within .rich-table-controls-host),.rich-prose-host :deep(.rich-table-wrap.is-active .rich-table-controls-host){opacity:1;visibility:inherit;pointer-events:auto}.rich-prose-host :deep(.rich-table){width:100%;min-width:480px;border:1px solid var(--editor-line,var(--border-default));border-collapse:separate;border-spacing:0;border-radius:10px;background:var(--editor-card,var(--bg-surface));font-size:14px}.rich-prose-host :deep(.rich-table th),.rich-prose-host :deep(.rich-table td){position:relative;padding:8px 12px;border-right:1px solid var(--editor-line,var(--border-default));border-bottom:1px solid var(--editor-line,var(--border-default));text-align:left;vertical-align:top;outline:none}.rich-prose-host :deep(.rich-table th){background:var(--bg-surface-alt);color:var(--editor-muted,var(--text-secondary));font-size:12px;font-weight:600}.rich-prose-host :deep(.rich-table tr:last-child td){border-bottom:0}.rich-prose-host :deep(.rich-table th:last-child),.rich-prose-host :deep(.rich-table td:last-child){border-right:0}.rich-prose-host :deep(.rich-table tr:first-child th:first-child){border-top-left-radius:9px}.rich-prose-host :deep(.rich-table tr:first-child th:last-child){border-top-right-radius:9px}.rich-prose-host :deep(.rich-table tr:last-child td:first-child){border-bottom-left-radius:9px}.rich-prose-host :deep(.rich-table tr:last-child td:last-child){border-bottom-right-radius:9px}
.rich-prose-host :deep(.rich-table-wrap){padding-top:64px;padding-bottom:58px}
.rich-table-overflow-cue-layer{position:absolute;inset:0;z-index:32;overflow:hidden;pointer-events:none}
.rich-table-overflow-cue-layer :deep(.rich-table-overflow-cue){position:absolute;z-index:1;width:18px;box-sizing:border-box;background:linear-gradient(to left,color-mix(in srgb,var(--editor-text,var(--text-primary)) 42%,transparent),transparent);pointer-events:none}
.rich-prose-host :deep(.rich-table-affordances-host){position:absolute;inset:0;z-index:31;opacity:0;visibility:hidden;pointer-events:none;transition:opacity 120ms ease,visibility 120ms ease}
.rich-prose-host :deep(.rich-table-wrap:hover .rich-table-affordances-host),.rich-prose-host :deep(.rich-table-wrap:focus-within .rich-table-affordances-host),.rich-prose-host :deep(.rich-table-wrap.is-active .rich-table-affordances-host){opacity:1;visibility:inherit;pointer-events:none}
.rich-prose-host :deep(.rich-table-add-row),.rich-prose-host :deep(.rich-table-add-column){position:absolute;display:grid;place-items:center;padding:0;border:1px dashed var(--border-strong,#cbd5e1);border-radius:6px;background:transparent;color:var(--editor-dim,var(--text-muted));font:500 15px/1 var(--font-body,system-ui,sans-serif);cursor:pointer;pointer-events:auto}
.rich-prose-host :deep(.rich-table-add-row){left:26px;right:26px;bottom:36px;height:18px}
.rich-prose-host :deep(.rich-table-add-column){top:64px;right:4px;bottom:58px;width:18px}
.rich-prose-host :deep(.rich-table-add-row:hover),.rich-prose-host :deep(.rich-table-add-column:hover){border-color:var(--editor-accent,var(--accent-primary));background:var(--editor-accent-soft,var(--bg-info));color:var(--editor-accent,var(--accent-primary-hover))}
.rich-prose-host :deep(.rich-table-add-row:disabled),.rich-prose-host :deep(.rich-table-add-column:disabled){opacity:.38;cursor:default}
.rich-prose-host :deep(.rich-table-tab-hint){position:absolute;right:26px;bottom:8px;display:flex;align-items:center;gap:6px;padding:3px 8px;border-radius:7px;background:var(--editor-text,var(--text-primary));color:var(--editor-paper,var(--bg-page));font-size:11.5px;line-height:1.3;white-space:nowrap}
.rich-prose-host :deep(.rich-table-tab-hint kbd){padding:1px 5px;border:1px solid color-mix(in srgb,var(--editor-paper,var(--bg-page)) 35%,transparent);border-radius:5px;background:transparent;color:inherit;font:10.5px var(--font-mono,monospace)}
.rich-prose-host :deep(.rich-table tr>:first-child::before){position:absolute;top:50%;left:-23px;transform:translateY(-50%);content:"⋮⋮";color:var(--editor-dim,var(--text-muted));font-size:12px;letter-spacing:-4px;opacity:0;pointer-events:none}
.rich-prose-host :deep(.rich-table tr:first-child>td::after),.rich-prose-host :deep(.rich-table tr:first-child>th::after){position:absolute;top:-20px;left:50%;transform:translateX(-50%) rotate(90deg);content:"⋮⋮";color:var(--editor-dim,var(--text-muted));font-size:12px;letter-spacing:-4px;opacity:0;pointer-events:none}
.rich-prose-host :deep(.rich-table-wrap:hover .rich-table tr>:first-child::before),.rich-prose-host :deep(.rich-table-wrap:focus-within .rich-table tr>:first-child::before),.rich-prose-host :deep(.rich-table-wrap.is-active .rich-table tr>:first-child::before),.rich-prose-host :deep(.rich-table-wrap:hover .rich-table tr:first-child>td::after),.rich-prose-host :deep(.rich-table-wrap:hover .rich-table tr:first-child>th::after),.rich-prose-host :deep(.rich-table-wrap:focus-within .rich-table tr:first-child>td::after),.rich-prose-host :deep(.rich-table-wrap:focus-within .rich-table tr:first-child>th::after),.rich-prose-host :deep(.rich-table-wrap.is-active .rich-table tr:first-child>td::after),.rich-prose-host :deep(.rich-table-wrap.is-active .rich-table tr:first-child>th::after){opacity:1}
.rich-prose-host :deep(.rich-table-wrap.is-active .rich-table .rich-cell-column-selected){background:color-mix(in srgb,var(--editor-accent,var(--accent-primary)) 5%,var(--editor-card,var(--bg-surface)))!important}
.rich-prose-host :deep(.rich-table-wrap.is-active .rich-table .rich-cell-focused){box-shadow:inset 0 0 0 2px var(--editor-accent,var(--accent-primary));background:color-mix(in srgb,var(--editor-accent,var(--accent-primary)) 7%,var(--editor-card,var(--bg-surface)))!important}
.rich-prose-host :deep(.rich-table td.rich-status-done::before),.rich-prose-host :deep(.rich-table td.rich-status-review::before),.rich-prose-host :deep(.rich-table td.rich-status-open::before),.rich-prose-host :deep(.rich-table td.rich-status-not-started::before){display:inline-block;width:7px;height:7px;margin:0 6px 1px 0;border-radius:50%;background:var(--editor-dim,var(--text-muted));content:"";vertical-align:middle}.rich-prose-host :deep(.rich-table td.rich-status-done::before){background:var(--status-success,#16a34a)}.rich-prose-host :deep(.rich-table td.rich-status-review::before){background:var(--status-warning,#d97706)}.rich-prose-host :deep(.rich-table td.rich-status-open::before){background:var(--status-error,#dc2626)}
.rich-prose-host :deep(.rich-quote-attribution){display:block;margin-top:4px;color:var(--editor-dim,var(--text-muted));font-size:12.5px;line-height:1.5}
.rich-prose-host :deep(.rich-link-selection){background:color-mix(in srgb,var(--editor-accent,var(--accent-primary)) 26%,transparent);border-radius:2px}
.rich-markdown-editor.link-open .rich-prose-host :deep(.ProseMirror ::selection){background:color-mix(in srgb,var(--editor-accent,var(--accent-primary)) 26%,transparent)}
.rich-prose-host :deep(.rich-opaque-chip){display:inline-flex;align-items:center;gap:8px;max-width:100%;margin:4px 0;padding:5px 9px;border:1px solid var(--editor-line,var(--border-default));border-radius:9px;background:var(--editor-card,var(--bg-surface));color:var(--editor-muted,var(--text-secondary));font-size:12px}.rich-prose-host :deep(.rich-opaque-chip button){border:0;border-radius:6px;background:transparent;color:var(--editor-accent,var(--accent-primary));font:600 11.5px var(--font-body,inherit);cursor:pointer}.rich-prose-host :deep(.rich-opaque-chip button:hover){background:var(--editor-accent-soft,var(--bg-info))}
.rich-prose-host :deep(.rich-opaque-card){display:flex;align-items:center;justify-content:space-between;width:100%;padding:10px 12px}.rich-prose-host :deep(.rich-opaque-label){overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rich-context-menu{position:absolute;z-index:38;display:grid;min-width:180px;padding:5px;border:1px solid var(--editor-line,var(--border-default));border-radius:10px;background:var(--editor-card,var(--bg-surface));box-shadow:0 1px 2px color-mix(in srgb,var(--editor-text,var(--text-primary)) 6%,transparent),0 16px 40px color-mix(in srgb,var(--editor-text,var(--text-primary)) 14%,transparent);color:var(--editor-text,var(--text-primary));font:500 12.5px var(--font-body,inherit)}.rich-context-menu button{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:7px 9px;border:0;border-radius:7px;background:transparent;color:inherit;text-align:left;cursor:pointer}.rich-context-menu button:hover:not(:disabled){background:var(--editor-accent-soft,var(--bg-info))}.rich-context-menu button:disabled{opacity:.4;cursor:default}.rich-context-menu kbd{color:var(--editor-dim,var(--text-muted));font:10.5px var(--font-mono,monospace)}
.rich-prose-host :deep(.ProseMirror-focused){outline:none}
.rich-prose-host :deep(.rich-table:not(.rich-table-header-off) tr:first-child>td){background:var(--bg-surface-alt);color:var(--editor-muted,var(--text-secondary));font-size:12px;font-weight:600}
.rich-prose-host :deep(.rich-table:not(.rich-table-header-off) tr:first-child>td:first-child){border-top-left-radius:9px}
.rich-prose-host :deep(.rich-table:not(.rich-table-header-off) tr:first-child>td:last-child){border-top-right-radius:9px}
@media(max-width:900px){.rich-editor-canvas{padding:0 0 18px}.rich-prose-host :deep(.rich-table-wrap){margin-right:-12px;margin-left:-26px;padding-right:12px;padding-left:26px}}
@media(max-width:640px){.rich-prose-host :deep(.rich-table-wrap){box-sizing:border-box;width:100%;max-width:100%;margin-right:0;margin-left:0;padding-right:0;padding-left:0}.rich-prose-host :deep(.rich-table-controls){left:4px;max-width:calc(100% - 8px)}.rich-prose-host :deep(.rich-table-add-row){left:0;right:0}.rich-prose-host :deep(.rich-table-tab-hint){right:0}}
</style>

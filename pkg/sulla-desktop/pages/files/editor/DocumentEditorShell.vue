<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="document-editor-shell" @keydown.esc="closeMenus" @keydown.meta.s.prevent="saveNow" @keydown.ctrl.s.prevent="saveNow" @contextmenu.prevent="openEditorContextMenu">
    <header v-if="!loading && (editorType.id!=='html' || loadError)" class="editor-bar">
      <button class="back" type="button" @click="emit('back')"><span v-html="icons.arrowLeft" /> Files</button>
      <div class="bar-spacer" />
      <span class="save-chip" :class="saveState"><i />{{ saveLabel }}</span>
      <div class="presence" aria-label="Present collaborators"><span v-for="peer in peers" :key="peer.id" :title="peer.name">{{ peer.kind==='user'?ownerInitial:peer.name.slice(0,1).toUpperCase() }}</span></div>
      <span
        v-if="downloadAction.state.error"
        class="download-error"
        role="alert"
      >{{ downloadAction.state.error }}</span>
      <button
        class="icon-button"
        type="button"
        title="Download"
        :aria-label="'Download ' + fileName"
        :disabled="downloadAction.state.busy || loading"
        @click="download"
        v-html="downloadIcon"
      />
      <button class="icon-button" type="button" title="History" :aria-pressed="drawer==='history'" @click="toggleDrawer('history')" v-html="icons.history" />
      <button class="icon-button" type="button" title="Share" @click="openShare" v-html="icons.share" />
      <div ref="moreMenu" class="more-wrap"><button class="icon-button" type="button" title="More" :aria-expanded="moreOpen" @click="moreOpen=!moreOpen" v-html="icons.more" /><div v-if="moreOpen" class="more-menu"><button type="button" @click="moreOpen=false;toggleDrawer('links')">Links</button></div></div>
    </header>

    <DocumentLoadingState v-if="loading" message="Loading document…" />
    <DocumentLoadingState
      v-else-if="loadError"
      variant="error"
      class="editor-error-state"
      :message="loadError"
      show-refresh
      @refresh="load()"
    />
    <template v-else>
      <main :class="editorType.id==='html'?'html-sheet':'paper-sheet'" :style="editorType.id==='html'?undefined:{maxWidth:`${pageWidth}px`}">
        <template v-if="editorType.id!=='html'">
          <div v-for="side in pageEdges" :key="side" :class="['page-edge',side,{dragging:resizingSide===side}]" role="separator" aria-orientation="vertical" :aria-valuenow="pageWidth" aria-label="Page width" title="Drag to resize the page · double-click to reset" @pointerdown.prevent="startPageResize($event,side)" @dblclick="resetPageWidth" />
          <div class="cover" />
          <h1><input v-if="editingTitle" ref="titleInput" v-model="titleDraft" class="title-input" aria-label="Document title" :readonly="renaming" @keydown.enter.prevent="commitTitle" @keydown.esc.stop.prevent="cancelTitle" @blur="commitTitle"><button v-else type="button" class="title-button" :disabled="readOnly||renaming" title="Rename document" @click="editTitle">{{ title }}</button></h1>
          <p v-if="renameError" class="rename-error" role="alert">{{ renameError }}</p>
          <div class="properties">
            <span class="property">{{ editorType.label }} <b>{{ fileName }}</b></span>
            <button v-for="(value,key) in properties" :key="key" type="button" class="property" :disabled="readOnly" @click="area?.revealProperties?.()">{{ key }} <b>{{ value }}</b></button>
            <button v-if="editorType.id==='markdown'&&!readOnly" type="button" class="property" @click="area?.addProperty?.()">＋ Property</button>
            <span v-if="readOnly" class="property readonly">Read only</span>
          </div>
        </template>
        <p v-if="encodingReadOnly" class="source-warning" role="status">This file isn’t valid UTF-8. It’s open read-only so the original bytes stay unchanged.</p>
        <p v-else-if="mixedLineEndings" class="source-warning" role="status">This file mixes line endings. It’s open read-only so the original text stays unchanged.</p>
        <p v-else-if="overLiveLimit" class="source-warning" role="status">This file is over the 8 MiB live-editing limit. It’s open as read-only source to keep it responsive.</p>
        <section v-if="remoteEdit" class="remote-edit-banner" role="status">
          <div class="remote-edit-copy"><b>{{ remoteEditWriterLabel }}</b><span> while you had it open. Your unsaved edits stay in the document.</span></div>
          <div class="remote-edit-actions"><button type="button" @click="remoteEditShown=!remoteEditShown">{{ remoteEditShown?'Hide changes':'Show changes' }}</button><button type="button" class="primary" @click="keepMine">Keep mine</button><button type="button" @click="useRemoteVersion">{{ remoteEditIsSulla?"Use Sulla's version":'Use their version' }}</button></div>
          <pre v-if="remoteEditShown&&remoteDiff" class="remote-edit-diff"><del v-if="remoteDiff.removed">− {{ remoteDiff.removed }}</del><ins v-if="remoteDiff.inserted">+ {{ remoteDiff.inserted }}</ins></pre>
        </section>
        <p v-if="remoteEditDraft!==null" class="source-warning" role="status">Your edits were preserved separately because they overlap the remote change. <button type="button" @click="restoreRemoteDraft">Restore my edits</button></p>
        <p v-if="restoreNotice" class="restore-notice" role="status">{{ restoreNotice }}</p>
        <component :is="renderedEditorComponent" ref="area" v-model="content" :read-only="readOnly" :source-only="renderedEditorComponent===TextEditingArea&&(encodingReadOnly||overLiveLimit||mixedLineEndings)" :live="liveBinding" :file-name="fileName" :file-path="props.item.path" :files="props.files??[]" :save-state="saveState" :saved-source="editorType.id==='html'?savedContent:undefined" :preview-url="editorType.id==='html'?effectiveHtmlPreviewUrl:undefined" :asset-base-url="editorType.id==='html'?effectiveHtmlAssetBaseUrl:undefined" :reload-key="editorType.id==='html'?htmlReloadSeq:undefined" :sandbox-flags="editorType.id==='html'?htmlSandboxFlags:undefined" :on-frame-render="editorType.id==='html'?handleHtmlFrameRender:undefined" :on-request-edit="editorType.id==='html'?requestHtmlSource:undefined" :on-request-source="editorType.id==='html'?requestHtmlSource:undefined" :source-loaded="editorType.id==='html'?htmlSourceLoaded:undefined" :peers="htmlPeers" :on-back="htmlBack" :on-rename="renameHtml" :on-history="htmlHistory" :on-share="openShare" :on-save="saveNow" :on-create-bookmark="createFileBookmark" :on-navigate="requestFileNavigation" :on-open-external="openExternal" :can-back="props.canBack" :can-forward="props.canForward" :on-navigate-history="navigateHistory" @update:model-value="queueSave" @insert-menu="openInsertMenu">
          <template
            #download
          >
            <span
              v-if="downloadAction.state.error"
              class="download-error"
              role="alert"
            >{{ downloadAction.state.error }}</span>
            <button
              class="shb-wb-ib"
              type="button"
              title="Download"
              :aria-label="'Download ' + fileName"
              :disabled="downloadAction.state.busy"
              @click="download"
              v-html="downloadIcon"
            />
          </template>
        </component>
        <div v-if="slashOpen" ref="insertMenu" class="slash-menu" role="menu" tabindex="-1" aria-label="Insert block" @keydown="navigateMenu" :style="{left:`${menuPoint.x}px`,top:`${menuPoint.y}px`}">
          <section v-for="section in menuSections" :key="section.label"><h2>{{ section.label }}</h2><button v-for="entry in section.entries" :key="entry.label" type="button" role="menuitem" :disabled="entry.disabled" @click="insertMarkdown(entry.text)"><span v-html="entry.icon" /><div><b>{{ entry.label }}</b><small>{{ entry.description }}</small></div></button></section>
        </div>
      </main>
      <div v-if="editorContextMenu" class="editor-context-menu" role="menu" :style="{left:`${editorContextMenu.x}px`,top:`${editorContextMenu.y}px`}" @contextmenu.prevent>
        <button type="button" role="menuitem" @click="createFileBookmark">Add to bookmarks</button><hr>
        <button type="button" role="menuitem" :disabled="readOnly" @click="runEditorCommand('cut')">Cut</button>
        <button type="button" role="menuitem" @click="runEditorCommand('copy')">Copy</button>
        <button type="button" role="menuitem" :disabled="readOnly" @click="runEditorCommand('paste')">Paste</button>
        <button type="button" role="menuitem" @click="runEditorCommand('selectAll')">Select all</button>
      </div>
      <div v-if="bookmarkNotice" class="bookmark-notice" role="status"><span>{{ bookmarkNotice }}</span><button type="button" @click="openBookmarksForMove">Move</button></div>
      <aside v-if="drawer" class="drawer">
        <div class="drawer-heading"><h2>{{ drawer==='history'?'History':'Links' }}</h2><button type="button" aria-label="Close drawer" @click="drawer=null">×</button></div>
        <template v-if="drawer==='history'"><p v-if="drawerLoading">Loading versions…</p><article v-for="version in versions" :key="version.id"><b>{{ version.versionNumber ? `v${version.versionNumber}` : shortVersion(version.id) }}</b><span>· {{ versionAuthor(version) }}</span><small>{{ formatDate(version.created_at) }}<template v-if="version.message"> · {{ version.message }}</template></small><button v-if="!version.current&&!version.deleted" type="button" :disabled="restoring||readOnly||saveState==='saving'" @click="restoreVersion(version)">{{ restoring?'Restoring…':'Restore' }}</button></article><p v-if="!drawerLoading&&!versions.length">No earlier versions.</p></template>
        <template v-else><p v-if="drawerLoading">Loading links…</p><article v-for="link in links" :key="link.id"><b>{{ link.path.split('/').at(-1) }}</b><span>{{ link.kind.replace('_',' ') }}</span><small>{{ link.direction }}</small></article><p v-if="!drawerLoading&&!links.length">No links yet.</p></template>
      </aside>
      <ShareSheet v-if="shareTarget" :data-source="dataSource" :target="shareTarget" @close="shareTarget=null" />
      <p v-if="shareError" class="rename-error" role="alert">{{ shareError }}</p>
      <details v-if="recoveryDrafts.length" class="live-recovery">
        <summary>The file was replaced. Local drafts were not synced.</summary>
        <label v-for="(draft,index) in recoveryDrafts" :key="index">Copy any edits you want to keep
          <textarea :value="draft" readonly rows="4" />
        </label>
      </details>
      <div v-if="conflict" class="conflict-banner" role="alert"><b>This file changed elsewhere.</b><span>Your text is still here.</span><button type="button" @click="reloadLatest">Reload latest</button><button type="button" class="primary" @click="keepMine">Keep mine</button></div>
      <div v-else-if="saveError" class="conflict-banner error" role="alert"><b>Couldn't save.</b><span>{{ saveError }}</span><button type="button" @click="saveNow">Try again</button></div>
    </template>
  </div>
</template>
<script setup lang="ts">
import { computed, nextTick, markRaw, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import type { EditorCollaboration } from './codeMirror';
import { DocumentErrorFormatter } from './DocumentErrorFormatter';
import DocumentLoadingState from './DocumentLoadingState.vue';
import { HtmlAssetBaseUrlResolver } from './HtmlAssetBaseUrlResolver';
import { LiveDocumentSessionController, type LiveRemoteEdit } from './LiveDocumentSessionController';
import { FileDownloadAction } from '../FileDownloadAction';
import TextEditingArea from './TextEditingArea.vue';
import { DocumentLineEndings } from './DocumentLineEndings';
import { DocumentTextDecoder } from './DocumentTextDecoder';
import ShareSheet from '../ShareSheet.vue';
import { documentEditorExtensions } from './editorTypes';
import { editorTypeForPath } from './registry';
import type { FilesDataSource, FilesDetail, FilesItem, FilesSnapshot, FilesVersion } from '../types';
import { useBookmarks } from '@pkg/composables/useBookmarks';
import type { FilesAppSessionInfo, FilesAppSessionRevokedEvent } from '@pkg/shared/filesAppBridge';
import { SullaFileBookmarkLink } from '@pkg/shared/sullaFileBookmark';
import { FilesAppHostBridge } from '../apps/FilesAppHostBridge';
import { FilesAppIpcClient } from '../apps/FilesAppIpcClient';
import { FilesAppNavigationError, FilesAppPageNavigator } from '../apps/FilesAppPageNavigator';

// Page width: drag either edge of the paper sheet. One width for every
// document, remembered across launches.
const PAGE_WIDTH_KEY='sulla.filesEditor.pageWidth', DEFAULT_PAGE_WIDTH=820, MIN_PAGE_WIDTH=520;
const maxPageWidth=()=>Math.max(MIN_PAGE_WIDTH,window.innerWidth-48);
const clampPageWidth=(value:number)=>Math.round(Math.min(maxPageWidth(),Math.max(MIN_PAGE_WIDTH,value)));
const pageWidth=ref(clampPageWidth(Number(localStorage.getItem(PAGE_WIDTH_KEY))||DEFAULT_PAGE_WIDTH));
const resizingSide=ref<'left'|'right'|null>(null);
const pageEdges=['left','right'] as const;
function savePageWidth(){localStorage.setItem(PAGE_WIDTH_KEY,String(pageWidth.value))}
function startPageResize(event:PointerEvent,side:'left'|'right'){
  const startX=event.clientX, startWidth=pageWidth.value, handle=event.currentTarget as HTMLElement;
  resizingSide.value=side; handle.setPointerCapture(event.pointerId);
  // The sheet is centred, so each pixel dragged grows it by two.
  const move=(e:PointerEvent)=>{const dx=e.clientX-startX;pageWidth.value=clampPageWidth(startWidth+(side==='right'?dx:-dx)*2)};
  const end=()=>{resizingSide.value=null;handle.removeEventListener('pointermove',move);handle.removeEventListener('pointerup',end);handle.removeEventListener('pointercancel',end);savePageWidth()};
  handle.addEventListener('pointermove',move);handle.addEventListener('pointerup',end);handle.addEventListener('pointercancel',end);
}
function resetPageWidth(){pageWidth.value=clampPageWidth(DEFAULT_PAGE_WIDTH);savePageWidth()}
// Another open editor window or tab changed the width.
function onPageWidthStorage(event:StorageEvent){if(event.key===PAGE_WIDTH_KEY&&event.newValue)pageWidth.value=clampPageWidth(Number(event.newValue)||DEFAULT_PAGE_WIDTH)}
function onWindowResize(){pageWidth.value=clampPageWidth(Number(localStorage.getItem(PAGE_WIDTH_KEY))||DEFAULT_PAGE_WIDTH)}
onMounted(()=>{window.addEventListener('storage',onPageWidthStorage);window.addEventListener('resize',onWindowResize)});
onBeforeUnmount(()=>{window.removeEventListener('storage',onPageWidthStorage);window.removeEventListener('resize',onWindowResize)});
const { addBookmark, records } = useBookmarks();
const editorContextMenu=ref<{x:number;y:number}|null>(null),bookmarkNotice=ref(''),editorContextTarget=ref<HTMLElement|null>(null);let bookmarkNoticeTimer:ReturnType<typeof setTimeout>|undefined;
function openEditorContextMenu(event:MouseEvent){editorContextTarget.value=(event.target as HTMLElement)?.closest('input,textarea,[contenteditable=true],.cm-content') as HTMLElement|null||document.activeElement as HTMLElement;const width=190,height=170;editorContextMenu.value={x:Math.max(6,Math.min(event.clientX,window.innerWidth-width-6)),y:Math.max(6,Math.min(event.clientY,window.innerHeight-height-6))};void nextTick(()=>document.querySelector<HTMLElement>('.editor-context-menu button')?.focus());}
function runEditorCommand(command:'cut'|'copy'|'paste'|'selectAll'){editorContextMenu.value=null;editorContextTarget.value?.focus();if(command==='paste'){void navigator.clipboard?.readText().then(value=>{editorContextTarget.value?.focus();document.execCommand('insertText',false,value)}).catch(()=>{});return}document.execCommand(command==='selectAll'?'selectAll':command);}
async function createFileBookmark(){editorContextMenu.value=null;const url=SullaFileBookmarkLink.build({id:props.item.id,path:props.item.path,name:fileName.value});const existing=records.value.find(record=>SullaFileBookmarkLink.parse(record.url||'')?.fileId===props.item.id);if(existing){bookmarkNotice.value='Already bookmarked';}else{await addBookmark({url,title:title.value||fileName.value});bookmarkNotice.value='Bookmarked — Move';}clearTimeout(bookmarkNoticeTimer);bookmarkNoticeTimer=setTimeout(()=>bookmarkNotice.value='',5000);}
function openBookmarksForMove(){const record=records.value.find(item=>SullaFileBookmarkLink.parse(item.url||'')?.fileId===props.item.id);if(record)window.dispatchEvent(new CustomEvent('sulla:bookmarks-reveal',{detail:{id:record.id}}));bookmarkNotice.value='';}
const props=defineProps<{ dataSource:FilesDataSource; item:FilesItem; collectionId?:string; files?:FilesItem[]; canBack?:boolean; canForward?:boolean; reloadKey?:number }>();
const emit=defineEmits<{ back:[]; saved:[item:FilesItem]; navigate:[href:string]; openExternal:[href:string]; navigateHistory:[direction:'back'|'forward'] }>();
// Yjs objects must never be wrapped in Vue proxies.
const liveBinding=shallowRef<EditorCollaboration|null>(null);
const liveEditingBlocked=ref(false);
const recoveryDrafts=shallowRef<readonly string[]>([]);
const liveState=ref<'live'|'syncing'|'offline'|null>(null),peers=ref<{id:string;name:string;kind:string}[]>([]);
let loadGeneration=0;let refreshGeneration=0;let htmlSourceGeneration=0;
const htmlSourceLoaded=ref(false);
let htmlSourceInFlight:{generation:number;sourceGen:number;promise:Promise<{source:string;savedSource:string}|null>}|null=null;
let activeVersionId:string|undefined;
let localEditedBeforeLive=false;
const errorFormatter=new DocumentErrorFormatter();
const area=ref<{revealProperties?:()=>void;insertBlock?:(text:string)=>void;addProperty?:()=>void;flushPendingSnapshot?:()=>void|Promise<void>}|null>(null);
const titleInput=ref<HTMLInputElement>(),editingTitle=ref(false),titleDraft=ref(''),renameError=ref(''),renaming=ref(false);
const insertMenu=ref<HTMLElement>(),moreMenu=ref<HTMLElement>(),moreOpen=ref(false),menuPoint=ref({x:0,y:0}),collection=ref<FilesSnapshot['collection']>();
const shareTarget=ref<InstanceType<typeof ShareSheet>['$props']['target']|null>(null),shareError=ref('');
const loading=ref(true), loadError=ref(''), content=ref(''), savedContent=ref(''), previewUrl=ref(''), htmlReloadSeq=ref(0);let previewToken=''; const baseVersionId=ref(''), saveState=ref<'saved'|'saving'|'merged'|'conflict'|'error'>('saved'), saveError=ref(''), conflict=ref<{currentVersionId:string}|null>(null), slashOpen=ref(false), drawer=ref<'history'|'links'|null>(null), drawerLoading=ref(false), versions=ref<FilesVersion[]>([]), detail=ref<FilesDetail|null>(null); let timer:ReturnType<typeof setTimeout>|undefined;
const encodingReadOnly=ref(false);
const remoteEdit=shallowRef<LiveRemoteEdit|null>(null),remoteEditShown=ref(false),remoteEditDraft=ref<string|null>(null),restoreNotice=ref(''),restoring=ref(false);let restoreNoticeTimer:ReturnType<typeof setTimeout>|undefined;
let saving=false,pendingSave=false,unmounted=false;
const liveController=new LiveDocumentSessionController({
  getGeneration:()=>loadGeneration,
  getContent:()=>content.value,
  getSavedContent:()=>savedContent.value,
  isSaving:()=>saving,
  hasPendingSave:()=>pendingSave,
  hasLocalEditsBeforeLive:()=>localEditedBeforeLive,
  hasConflict:()=>Boolean(conflict.value),
  clearPendingHttpSave:()=>{clearTimeout(timer);pendingSave=false;},
  setContent:value=>{content.value=value;},
  setSavedContent:value=>{savedContent.value=value;},
  setLiveBinding:binding=>{liveBinding.value=binding?markRaw(binding):null;},
  setLiveState:state=>{liveState.value=state;},
  setPeers:value=>{peers.value=value;},
  setRemoteEdit:value=>{const previous=remoteEdit.value;remoteEdit.value=value&&previous?{writer:value.writer,before:previous.before,after:value.after}:value;remoteEditShown.value=false;},
  setRecoveryDrafts:drafts=>{recoveryDrafts.value=drafts;},
  setEditingBlocked:blocked=>{liveEditingBlocked.value=blocked;},
});
const filesAppIpc=new FilesAppIpcClient();
const filesAppNavigator=new FilesAppPageNavigator();
const filesAppSession=shallowRef<FilesAppSessionInfo|null>(null);
let filesAppGeneration=0;
let filesAppRotating=false;
let filesAppAuthorityRecovering=false;
let pendingNavigatedSessionId:string|null=null;
const filesAppBridge=new FilesAppHostBridge(filesAppIpc,{
  onNavigate:(page:string)=>navigateFilesAppPage(page),
  onRevoked:(event:FilesAppSessionRevokedEvent)=>{void handleFilesAppRevoked(event)},
});
const htmlAssetBaseUrlResolver=new HtmlAssetBaseUrlResolver();
const effectiveHtmlPreviewUrl=computed(()=>filesAppSession.value?filesAppSession.value.previewUrl:previewUrl.value);
const effectiveHtmlAssetBaseUrl=computed(()=>htmlAssetBaseUrlResolver.resolve(effectiveHtmlPreviewUrl.value));
const htmlSandboxFlags=computed(()=>filesAppSession.value?'allow-scripts allow-forms allow-modals':undefined);
const extension=computed(()=>editorType.value.id==='code'?documentEditorExtensions.code.find(value=>fileName.value.toLowerCase().endsWith(value))??'':/\.sulla\.md$|\.(?:sulla|md|txt|html|htm)$/i.exec(fileName.value)?.[0]??'');
const documentLineEndings=new DocumentLineEndings();
const editorType=computed(()=>editorTypeForPath(props.item.path)!); const fileName=computed(()=>props.item.path.split('/').at(-1)??props.item.path); const title=computed(()=>fileName.value.slice(0,fileName.value.length-extension.value.length)); const properties=computed(()=>editorType.value.parse(content.value).properties); const mixedLineEndings=computed(()=>editorType.value.id!=='html'&&documentLineEndings.inspect(content.value).mixed); const overLiveLimit=computed(()=>new TextEncoder().encode(content.value).byteLength>8*1024*1024); const readOnly=computed(()=>encodingReadOnly.value||overLiveLimit.value||mixedLineEndings.value||liveEditingBlocked.value||(detail.value?.capabilities??props.item.capabilities)?.canEdit===false); const renderedEditorComponent=computed(()=>encodingReadOnly.value||overLiveLimit.value||mixedLineEndings.value?TextEditingArea:editorType.value.component); const ownerInitial=computed(()=>(props.item.ownerDisplayName||'J').trim()[0]?.toUpperCase()||'J'); const links=computed(()=>detail.value?.links??[]);
const htmlPeers=computed(()=>peers.value.map(peer=>({id:peer.id,name:peer.name,kind:peer.kind==='user'?'user' as const:'agent' as const})));
const remoteDiff=computed(()=>{const update=remoteEdit.value;if(!update)return null;const change=rangeDiff(update.before,update.after);return{removed:update.before.slice(change.from,change.to),inserted:change.insert}});
const remoteEditIsSulla=computed(()=>['agent','filesystem','restore'].includes(remoteEdit.value?.writer.kind??''));
const remoteEditWriterLabel=computed(()=>remoteEditIsSulla.value?'Sulla updated this file':remoteEdit.value?.writer.kind==='user'||remoteEdit.value?.writer.kind==='device'?'Another person updated this file':'A collaborator updated this file');
const saveLabel=computed(()=>liveState.value?(liveState.value==='live'?'Live':liveState.value==='syncing'?'Syncing…':'Offline'):saveState.value==='saving'?'Saving…':saveState.value==='merged'?`Merged · ${shortVersion(baseVersionId.value)}`:saveState.value==='conflict'?'Conflict':saveState.value==='error'?'Not saved':`Saved · ${shortVersion(baseVersionId.value)}`);
// The history drawer lists versions but never switches to one. Live sessions follow
// the service head; ordinary editors have an exact last-loaded/saved version.
const downloadAction = computed(() => {
  const fileId = props.item.id;
  return new FileDownloadAction((name, versionId) => props.dataSource.downloadFile(fileId, name, versionId));
});
function download() {
  return downloadAction.value.download(fileName.value, liveBinding.value || loadError.value ? undefined : baseVersionId.value || undefined);
}
const downloadIcon = '<svg viewBox="0 0 24 24"><path d="M12 5v11M7 11l5 5 5-5M4 19h16"/></svg>';
const icons={share:'<svg viewBox="0 0 24 24"><path d="M12 16V3m-4 4 4-4 4 4M5 12v8h14v-8"/></svg>',arrowLeft:'<svg viewBox="0 0 24 24"><path d="m15 18-6-6 6-6"/></svg>',history:'<svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/></svg>',link:'<svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.1 1.1M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.1-1.1"/></svg>',more:'<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></svg>',heading:'<svg viewBox="0 0 24 24"><path d="M5 4v16M19 4v16M5 12h14"/></svg>',list:'<svg viewBox="0 0 24 24"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>',check:'<svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="m7 12 3 3 7-7"/></svg>',table:'<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16"/></svg>',toggle:'<svg viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"/></svg>'};
const menuSections=[
 {label:'Components',entries:[{label:'Chart',description:'Bar, line or pie — data kept in the file',icon:icons.table,text:'',disabled:true},{label:'Checklist',description:'Tasks with owners',icon:icons.check,text:'- [ ] Task\n',disabled:false},{label:'Table',description:'Rows and columns',icon:icons.table,text:'| Column | Column |\n| --- | --- |\n|  |  |\n',disabled:false}]},
 {label:'Layout',entries:[{label:'Heading',description:'Section title',icon:icons.heading,text:'## Heading\n',disabled:false},{label:'List',description:'Bulleted list',icon:icons.list,text:'- List item\n',disabled:false},{label:'Toggle',description:'Collapsible section',icon:icons.toggle,text:'<details>\n<summary>Toggle</summary>\n\n</details>\n',disabled:false}]},
 {label:'Link',entries:[{label:'Link',description:'Link to a page or file',icon:icons.link,text:'[link](https://)',disabled:false}]},
];
function shortVersion(value:string){return value?`v${value.replace(/^version-/,'').slice(0,8)}`:'v—'}
function formatDate(value:string){const date=new Date(value);if(!Number.isFinite(date.getTime()))return '';const minutes=Math.max(0,Math.floor((Date.now()-date.getTime())/60000));if(minutes<1)return 'just now';if(minutes<60)return `${minutes} min ago`;if(minutes<1440)return `${Math.floor(minutes/60)} hr ago`;const yesterday=new Date();yesterday.setDate(yesterday.getDate()-1);if(date.toDateString()===yesterday.toDateString())return 'yesterday';return date.toLocaleDateString()}
function versionAuthor(version:FilesVersion){if(version.created_by_type==='agent')return peers.value.find(peer=>peer.id===version.created_by_id)?.name||'Sulla';if(version.created_by_type==='user'){if(version.created_by_id===collection.value?.ownerUserId||(props.item.createdByType==='user'&&version.created_by_id===props.item.createdById))return props.item.ownerDisplayName||'Owner';return peers.value.find(peer=>peer.id===version.created_by_id)?.name||'User'}return 'Sulla'}
async function loadCollection(){const snapshot=await props.dataSource.load();if(props.collectionId&&snapshot.collection.id!==props.collectionId)throw new Error('The document collection is not selected. Reopen this document from Files.');collection.value=snapshot.collection;return snapshot.collection}
function htmlBack(){emit('back')}
function decodeDocument(bytes:Uint8Array):string{const decoded=new DocumentTextDecoder().decode(bytes);encodingReadOnly.value=!decoded.validUtf8;return decoded.text}
function requestFileNavigation(href:string){
  if(filesAppSession.value){
    void navigateFilesAppPage(href).catch(()=>undefined);
    return;
  }
  emit('navigate',href);
}
function openExternal(href:string){emit('openExternal',href)}
function navigateHistory(direction:'back'|'forward'){emit('navigateHistory',direction)}
function htmlHistory(){void toggleDrawer('history')}
async function renameHtml(name:string){const suffix=extension.value;titleDraft.value=name.endsWith(suffix)?name.slice(0,-suffix.length):name;editingTitle.value=true;await commitTitle()}
async function editTitle(){if(readOnly.value||renaming.value)return;renameError.value='';titleDraft.value=title.value;editingTitle.value=true;await nextTick();titleInput.value?.focus();titleInput.value?.select()}
function cancelTitle(){editingTitle.value=false;titleDraft.value=title.value}
async function commitTitle(){if(!editingTitle.value||renaming.value)return;if(readOnly.value){cancelTitle();return}const name=titleDraft.value.trim();if(!name||name.includes('/')||name==='.'||name==='..'){renameError.value='Enter a name without slashes; the name cannot be empty, . or ..';cancelTitle();return}if(name===title.value){cancelTitle();return}renaming.value=true;renameError.value='';const item=props.item;try{const collectionId=props.collectionId||(await loadCollection()).id;const parent=item.path.slice(0,item.path.lastIndexOf('/')+1);const path=parent+name+extension.value;await props.dataSource.operate('move',collectionId,[{fileId:item.id,targetPath:path}]);if(props.item.id===item.id)emit('saved',{...props.item,path});editingTitle.value=false}catch(cause){renameError.value=`Couldn't rename: ${errorFormatter.format(cause)}`;cancelTitle()}finally{renaming.value=false}}
async function openShare(){shareError.value='';const item=props.item;try{const info=await loadCollection();if(props.item.id!==item.id)return;shareTarget.value={id:item.id,name:item.path.split('/').at(-1)||item.path,folder:false,path:item.path,collectionId:props.collectionId||info.id,orgId:info.orgId,ownerUserId:info.ownerUserId,assetKind:'file'}}catch(cause){shareError.value=`Couldn't open sharing: ${errorFormatter.format(cause)}`}}
async function openInsertMenu(point:{x:number;y:number}){if(readOnly.value||editorType.value.id!=='markdown')return;slashOpen.value=true;menuPoint.value=point;await nextTick();const rect=insertMenu.value?.getBoundingClientRect();menuPoint.value={x:Math.max(8,Math.min(point.x,window.innerWidth-(rect?.width??320)-8)),y:Math.max(8,Math.min(point.y,window.innerHeight-(rect?.height??480)-8))};insertMenu.value?.focus({preventScroll:true})}
function navigateMenu(event:KeyboardEvent){if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;event.preventDefault();const buttons=Array.from(insertMenu.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')??[]);if(!buttons.length)return;const index=buttons.indexOf(document.activeElement as HTMLButtonElement);const next=event.key==='Home'?0:event.key==='End'?buttons.length-1:event.key==='ArrowDown'?(index+1)%buttons.length:(index<0?buttons.length-1:(index-1+buttons.length)%buttons.length);buttons[next]?.focus()}
function closeMenus(){slashOpen.value=false;moreOpen.value=false;editorContextMenu.value=null}
function outsideClick(event:PointerEvent){const target=event.target as Node;if(!insertMenu.value?.contains(target))slashOpen.value=false;if(!moreMenu.value?.contains(target))moreOpen.value=false;if(!(event.target as HTMLElement)?.closest('.editor-context-menu'))editorContextMenu.value=null}
async function teardownFilesApp(closeRemoteSession:boolean):Promise<void>{
  filesAppGeneration+=1;
  filesAppRotating=false;
  filesAppAuthorityRecovering=false;
  pendingNavigatedSessionId=null;
  filesAppSession.value=null;
  await filesAppBridge.detach({closeRemoteSession});
}
async function navigateFilesAppPage(rawPage:string):Promise<void>{
  const current=filesAppSession.value;
  if(!current){
    throw new FilesAppNavigationError('SESSION_EXPIRED','Files App session is not active.');
  }
  const resolvedPage=filesAppNavigator.resolveRelativePage(current.activePage,rawPage);
  const { suffix }=filesAppNavigator.splitPageAndSuffix(resolvedPage);
  const generation=loadGeneration;
  const appGen=++filesAppGeneration;
  const sessionResult=await filesAppIpc.openSession({
    collectionId:current.collectionId,
    rootFolder:current.rootFolder,
    page:resolvedPage,
    previousSessionId:current.sessionId,
  });
  if(generation!==loadGeneration||appGen!==filesAppGeneration){
    if(sessionResult.ok)void filesAppIpc.closeSession({sessionId:sessionResult.data.sessionId});
    return;
  }
  if(!sessionResult.ok){
    throw new FilesAppNavigationError(sessionResult.code,sessionResult.error);
  }
  const nextPreviewUrl=filesAppNavigator.withPreservedQueryHash(sessionResult.data,suffix);
  const nextSession:FilesAppSessionInfo={...sessionResult.data,previewUrl:nextPreviewUrl};
  filesAppSession.value=nextSession;
  pendingNavigatedSessionId=nextSession.resolvedFileId!==props.item.id?nextSession.sessionId:null;
  emit('navigate',nextSession.activePage);
}
function revokeRegularHtmlPreview():void{
  if(!previewToken)return;
  const token=previewToken;
  previewToken='';
  previewUrl.value='';
  void props.dataSource.revokeHtmlPreview?.(token);
}
async function openRegularHtmlPreview(fileId:string,generation:number):Promise<void>{
  if(!props.dataSource.openHtmlPreview)return;
  const collectionId=props.collectionId||(await loadCollection()).id;
  if(generation!==loadGeneration||props.item.id!==fileId||filesAppSession.value)return;
  const grant=await props.dataSource.openHtmlPreview(collectionId,fileId);
  if(generation===loadGeneration&&props.item.id===fileId&&!filesAppSession.value){
    const previousToken=previewToken;
    previewToken=grant.token;
    previewUrl.value=grant.url;
    if(previousToken&&previousToken!==grant.token){
      void props.dataSource.revokeHtmlPreview?.(previousToken);
    }
  }else{
    void props.dataSource.revokeHtmlPreview?.(grant.token);
  }
}
async function fallbackToRegularHtmlPreview(fileId:string,generation:number):Promise<void>{
  if(generation!==loadGeneration||props.item.id!==fileId||filesAppSession.value)return;
  if(!previewUrl.value&&editorType.value.id==='html'){
    await openRegularHtmlPreview(fileId,generation).catch(()=>{});
  }
}
async function openFilesAppSession(fileId:string,generation:number,previousSessionId?:string):Promise<FilesAppSessionInfo|null>{
  const sessionResult=await filesAppIpc.openSession({fileId,...(previousSessionId?{previousSessionId}:{})});
  if(generation!==loadGeneration||props.item.id!==fileId){
    if(sessionResult.ok)void filesAppIpc.closeSession({sessionId:sessionResult.data.sessionId});
    return null;
  }
  if(!sessionResult.ok){
    return null;
  }
  revokeRegularHtmlPreview();
  filesAppSession.value=sessionResult.data;
  return sessionResult.data;
}
async function rotateFilesAppSession():Promise<void>{
  if(filesAppRotating||!filesAppSession.value||!filesAppIpc.isAvailable())return;
  const current=filesAppSession.value;
  const previousSessionId=current.sessionId;
  const { suffix }=filesAppNavigator.splitPageAndSuffix(current.previewUrl);
  const fileId=props.item.id;
  const generation=loadGeneration;
  const appGen=++filesAppGeneration;
  filesAppRotating=true;
  let failed=false;
  try{
    const sessionResult=await filesAppIpc.openSession({fileId,previousSessionId});
    if(generation!==loadGeneration||appGen!==filesAppGeneration||props.item.id!==fileId||filesAppSession.value?.sessionId!==previousSessionId){
      if(sessionResult.ok)void filesAppIpc.closeSession({sessionId:sessionResult.data.sessionId});
      return;
    }
    if(sessionResult.ok){
      const nextPreviewUrl=filesAppNavigator.withPreservedQueryHash(sessionResult.data,suffix);
      filesAppSession.value={...sessionResult.data,previewUrl:nextPreviewUrl};
    }else{
      filesAppSession.value=null;
      failed=true;
      await filesAppBridge.detach({closeRemoteSession:false});
      void filesAppIpc.closeSession({sessionId:previousSessionId});
    }
  }finally{
    if(appGen===filesAppGeneration)filesAppRotating=false;
  }
  if(failed&&generation===loadGeneration&&props.item.id===fileId){
    await fallbackToRegularHtmlPreview(fileId,generation);
  }
}
function handleHtmlFrameRender(state:{frame:HTMLIFrameElement;useSavedUrl:boolean;previewUrl:string}):void{
  const session=filesAppSession.value;
  if(!state.useSavedUrl||!session||state.previewUrl!==session.previewUrl){
    void filesAppBridge.detach({closeRemoteSession:false});
    return;
  }
  if(filesAppBridge.hasTransferred(session.sessionId)){
    void filesAppBridge.detach({closeRemoteSession:false});
    void rotateFilesAppSession();
    return;
  }
  filesAppBridge.attach(state.frame,session);
}
async function handleFilesAppRevoked(event:FilesAppSessionRevokedEvent):Promise<void>{
  const generation=loadGeneration;
  const fileId=props.item.id;
  const current=filesAppSession.value;
  if(current&&event.sessionId&&current.sessionId!==event.sessionId)return;
  const prevUrl=current?.previewUrl??'';
  const appGen=++filesAppGeneration;
  filesAppSession.value=null;
  if(event.reason==='authority-changed'&&!filesAppAuthorityRecovering&&filesAppIpc.isAvailable()&&editorType.value.id==='html'){
    filesAppAuthorityRecovering=true;
    let recoveredSession:FilesAppSessionInfo|null=null;
    try{
      const inspected=await filesAppIpc.inspect(fileId);
      if(generation!==loadGeneration||appGen!==filesAppGeneration||props.item.id!==fileId)return;
      if(inspected.ok&&inspected.data.hasManifest&&inspected.data.valid&&inspected.data.pageAllowed){
        recoveredSession=await openFilesAppSession(fileId,generation);
        if(generation!==loadGeneration||appGen!==filesAppGeneration||props.item.id!==fileId)return;
      }
    }finally{
      if(appGen===filesAppGeneration)filesAppAuthorityRecovering=false;
    }
    if(recoveredSession){
      if(recoveredSession.previewUrl===prevUrl&&prevUrl){
        htmlReloadSeq.value+=1;
      }
      return;
    }
  }
  await fallbackToRegularHtmlPreview(fileId,generation);
}
function startLiveForCurrentDoc(fileId:string,generation:number):void{
  if(activeVersionId||encodingReadOnly.value||overLiveLimit.value||mixedLineEndings.value||!props.dataSource.openLive)return;
  void liveController.connect(props.dataSource,fileId,generation);
}
function requestHtmlSource():Promise<{source:string;savedSource:string}|null>|{source:string;savedSource:string}|null{
  if(editorType.value.id!=='html')return {source:content.value,savedSource:savedContent.value};
  if(htmlSourceLoaded.value){
    startLiveForCurrentDoc(props.item.id,loadGeneration);
    return {source:content.value,savedSource:savedContent.value};
  }
  return ensureHtmlSourceLoaded();
}
function ensureHtmlSourceLoaded():Promise<{source:string;savedSource:string}|null>{
  const generation=loadGeneration;
  const sourceGen=htmlSourceGeneration;
  if(htmlSourceInFlight&&htmlSourceInFlight.generation===generation&&htmlSourceInFlight.sourceGen===sourceGen){
    return htmlSourceInFlight.promise;
  }
  const fileId=props.item.id;
  const version=baseVersionId.value||props.item.currentVersionId;
  const promise=(async():Promise<{source:string;savedSource:string}|null>=>{
    const preview=await props.dataSource.preview(fileId,version);
    if(generation!==loadGeneration||sourceGen!==htmlSourceGeneration||props.item.id!==fileId){
      return null;
    }
    const decoded=decodeDocument(preview.data);
    content.value=decoded;
    savedContent.value=decoded;
    htmlSourceLoaded.value=true;
    startLiveForCurrentDoc(fileId,generation);
    return {source:decoded,savedSource:decoded};
  })().finally(()=>{
    if(htmlSourceInFlight?.promise===promise){
      htmlSourceInFlight=null;
    }
  });
  htmlSourceInFlight={generation,sourceGen,promise};
  return promise;
}
async function load(versionId?:string){
  const generation=++loadGeneration;
  ++refreshGeneration;
  ++htmlSourceGeneration;
  activeVersionId=versionId;
  loading.value=true;
  loadError.value='';
  encodingReadOnly.value=false;
  remoteEdit.value=null;remoteEditShown.value=false;remoteEditDraft.value=null;restoreNotice.value='';clearTimeout(restoreNoticeTimer);
  clearTimeout(timer);
  pendingSave=false;
  const fileId=props.item.id;
  const isHtmlPreviewMode=!versionId&&editorType.value.id==='html';
  const adoptedSession=isHtmlPreviewMode&&filesAppSession.value&&pendingNavigatedSessionId===filesAppSession.value.sessionId&&filesAppSession.value.resolvedFileId===fileId?filesAppSession.value:null;
  pendingNavigatedSessionId=null;
  content.value='';
  savedContent.value='';
  htmlSourceLoaded.value=false;
  htmlSourceInFlight=null;
  localEditedBeforeLive=false;
  detail.value=null;
  baseVersionId.value='';
  saveState.value='saved';
  saveError.value='';
  conflict.value=null;
  try{
    await liveController.closeAll();
    if(generation!==loadGeneration)return;
    if(!adoptedSession){
      await teardownFilesApp(true);
      if(generation!==loadGeneration)return;
    }
    revokeRegularHtmlPreview();
    if(isHtmlPreviewMode){
      const setupHtmlPreview=async():Promise<{openedFilesApp:boolean}>=>{
        let openedFilesApp=false;
        if(filesAppIpc.isAvailable()){
          const inspectResult=await filesAppIpc.inspect(fileId);
          if(generation!==loadGeneration)return {openedFilesApp:false};
          if(inspectResult.ok&&inspectResult.data.hasManifest&&inspectResult.data.valid&&inspectResult.data.pageAllowed){
            if(adoptedSession&&filesAppSession.value?.sessionId===adoptedSession.sessionId){
              openedFilesApp=true;
            }else{
              openedFilesApp=Boolean(await openFilesAppSession(fileId,generation));
              if(generation!==loadGeneration)return {openedFilesApp:false};
            }
          }else if(adoptedSession){
            await teardownFilesApp(true);
            if(generation!==loadGeneration)return {openedFilesApp:false};
          }
        }else if(adoptedSession){
          await teardownFilesApp(true);
          if(generation!==loadGeneration)return {openedFilesApp:false};
        }
        if(generation!==loadGeneration)return {openedFilesApp:false};
        if(!openedFilesApp&&props.dataSource.openHtmlPreview){
          await openRegularHtmlPreview(fileId,generation);
        }
        return {openedFilesApp};
      };
      const [detailSettled,previewSettled]=await Promise.allSettled([
        props.dataSource.detail(fileId),
        setupHtmlPreview(),
      ]);
      if(generation!==loadGeneration)return;
      if(detailSettled.status==='rejected'||previewSettled.status==='rejected'){
        revokeRegularHtmlPreview();
        await teardownFilesApp(true);
        if(generation!==loadGeneration)return;
        throw detailSettled.status==='rejected'?detailSettled.reason:previewSettled.reason;
      }
      const metadata=detailSettled.value;
      const loadedVersion=metadata.version?.id||props.item.currentVersionId;
      if(!previewSettled.value.openedFilesApp&&!props.dataSource.openHtmlPreview){
        const preview=await props.dataSource.preview(fileId,loadedVersion);
        if(generation!==loadGeneration)return;
        const decoded=decodeDocument(preview.data);
        content.value=decoded;
        savedContent.value=decoded;
        htmlSourceLoaded.value=true;
      }
      baseVersionId.value=loadedVersion;
      detail.value=metadata;
      saveState.value='saved';
      conflict.value=null;
    }else{
      const metadata=await props.dataSource.detail(fileId);
      if(generation!==loadGeneration)return;
      const loadedVersion=versionId||metadata.version?.id||props.item.currentVersionId;
      const preview=await props.dataSource.preview(fileId,loadedVersion);
      if(generation!==loadGeneration)return;
      const decoded=decodeDocument(preview.data);
      content.value=decoded;
      savedContent.value=decoded;
      htmlSourceLoaded.value=true;
      baseVersionId.value=loadedVersion;
      detail.value=metadata;
      saveState.value='saved';
      conflict.value=null;
      if(!versionId&&props.dataSource.openLive){
        startLiveForCurrentDoc(fileId,generation);
      }
    }
  }catch(cause){
    if(generation===loadGeneration)loadError.value=errorFormatter.format(cause);
  }finally{
    if(generation===loadGeneration)loading.value=false;
  }
}
async function refreshInPlace(){
  if(loadError.value){await load();return}
  if(loading.value||saving||conflict.value||saveState.value==='saving'||content.value!==savedContent.value)return;
  const generation=loadGeneration;
  const refreshGen=++refreshGeneration;
  const fileId=props.item.id;
  const isStaleOrDirty=()=>generation!==loadGeneration||refreshGen!==refreshGeneration||props.item.id!==fileId||saving||Boolean(conflict.value)||saveState.value==='saving'||content.value!==savedContent.value;
  try{
    const metadata=await props.dataSource.detail(fileId);
    if(isStaleOrDirty())return;
    const latestVersion=metadata.version?.id||props.item.currentVersionId;
    const usingFilesApp=editorType.value.id==='html'&&Boolean(filesAppSession.value);
    const shouldFetchSource=editorType.value.id!=='html'||htmlSourceLoaded.value||(!usingFilesApp&&!props.dataSource.openHtmlPreview);
    const preview=shouldFetchSource?await props.dataSource.preview(fileId,latestVersion):null;
    if(isStaleOrDirty())return;
    let nextGrant:{token:string;url:string}|null=null;
    let nextFilesAppSession:FilesAppSessionInfo|null=null;
    let filesAppRotationFailed=false;
    let failedPreviousSessionId:string|null=null;
    const filesAppRotationAlreadyInFlight=usingFilesApp&&filesAppRotating;
    if(usingFilesApp){
      const currentSession=filesAppSession.value;
      if(currentSession&&!filesAppRotationAlreadyInFlight&&filesAppIpc.isAvailable()){
        const previousSessionId=currentSession.sessionId;
        const { suffix }=filesAppNavigator.splitPageAndSuffix(currentSession.previewUrl);
        const appGen=++filesAppGeneration;
        filesAppRotating=true;
        try{
          const sessionResult=await filesAppIpc.openSession({fileId,previousSessionId});
          if(isStaleOrDirty()||appGen!==filesAppGeneration||filesAppSession.value?.sessionId!==previousSessionId){
            if(sessionResult.ok)void filesAppIpc.closeSession({sessionId:sessionResult.data.sessionId});
            return;
          }
          if(sessionResult.ok){
            const nextPreviewUrl=filesAppNavigator.withPreservedQueryHash(sessionResult.data,suffix);
            nextFilesAppSession={...sessionResult.data,previewUrl:nextPreviewUrl};
          }else{
            filesAppRotationFailed=true;
            failedPreviousSessionId=previousSessionId;
          }
        }finally{
          if(appGen===filesAppGeneration)filesAppRotating=false;
        }
      }
    }else if(editorType.value.id==='html'&&props.dataSource.openHtmlPreview){
      try{
        const collectionId=props.collectionId||(await loadCollection()).id;
        if(isStaleOrDirty()||Boolean(filesAppSession.value))return;
        const grant=await props.dataSource.openHtmlPreview(collectionId,fileId);
        if(isStaleOrDirty()||Boolean(filesAppSession.value)){
          void props.dataSource.revokeHtmlPreview?.(grant.token);
          return;
        }
        nextGrant=grant;
      }catch{
        if(isStaleOrDirty()||Boolean(filesAppSession.value))return;
      }
    }
    const prevContent=content.value;
    const prevSaved=savedContent.value;
    const prevUrl=effectiveHtmlPreviewUrl.value;
    if(latestVersion!==baseVersionId.value){
      htmlSourceGeneration+=1;
    }
    detail.value=metadata;
    baseVersionId.value=latestVersion;
    if(preview){
      const nextContent=decodeDocument(preview.data);
      if(!liveController.isActive){
        content.value=nextContent;
        savedContent.value=nextContent;
        saveState.value='saved';
      }else if(liveState.value!=='offline'&&content.value===savedContent.value){
        content.value=nextContent;
        savedContent.value=nextContent;
      }
    }
    if(nextFilesAppSession){
      filesAppSession.value=nextFilesAppSession;
    }else if(filesAppRotationFailed){
      filesAppSession.value=null;
      const attachedSessionId=filesAppBridge.currentSessionId;
      await filesAppBridge.detach({closeRemoteSession:true});
      if(failedPreviousSessionId&&attachedSessionId!==failedPreviousSessionId){
        void filesAppIpc.closeSession({sessionId:failedPreviousSessionId});
      }
      if(generation!==loadGeneration||props.item.id!==fileId)return;
      await fallbackToRegularHtmlPreview(fileId,generation);
      return;
    }else if(nextGrant){
      const previousToken=previewToken;
      previewToken=nextGrant.token;
      previewUrl.value=nextGrant.url;
      if(previousToken&&previousToken!==nextGrant.token){
        void props.dataSource.revokeHtmlPreview?.(previousToken);
      }
    }
    const contentChanged=content.value!==prevContent||savedContent.value!==prevSaved;
    const urlChanged=effectiveHtmlPreviewUrl.value!==prevUrl;
    if(editorType.value.id==='html'&&!contentChanged&&!urlChanged&&!filesAppRotationAlreadyInFlight&&!filesAppRotating){
      htmlReloadSeq.value+=1;
    }
  }catch{}
}
function queueSave(){if(readOnly.value)return;if(editorType.value.id==='html'&&!htmlSourceLoaded.value)return;if(liveController.edit(content.value))return;localEditedBeforeLive=true;saveState.value='saving';conflict.value=null;saveError.value='';clearTimeout(timer);timer=setTimeout(saveNow,850)}
// Single-range diff: enough to tell whether two edits touch the same span.
function rangeDiff(from:string,to:string){let start=0;while(start<from.length&&start<to.length&&from[start]===to[start])start++;let end=0;while(end<from.length-start&&end<to.length-start&&from[from.length-1-end]===to[to.length-1-end])end++;return{from:start,to:from.length-end,insert:to.slice(start,to.length-end)}}
// Applies the server's merged changes on top of text typed while the save was in flight; null when both touched the same span.
function rebase(sent:string,merged:string,local:string):string|null{if(local===sent)return merged;const theirs=rangeDiff(sent,merged),mine=rangeDiff(sent,local);if(theirs.to<=mine.from)return local.slice(0,theirs.from)+theirs.insert+local.slice(theirs.to);if(theirs.from>=mine.to){const shift=mine.insert.length-(mine.to-mine.from);return local.slice(0,theirs.from+shift)+theirs.insert+local.slice(theirs.to+shift)}return null}
async function saveNow(){
  if(saving){pendingSave=true;return}
  const requestGeneration=loadGeneration;const requestFileId=props.item.id;
  await area.value?.flushPendingSnapshot?.();
  if(requestGeneration!==loadGeneration||props.item.id!==requestFileId)return;
  if(editorType.value.id==='html'&&!htmlSourceLoaded.value)return;
  if(liveController.edit(content.value))return;
  clearTimeout(timer);
  if(readOnly.value||loading.value)return;
  if(content.value===savedContent.value){pendingSave=false;saveState.value='saved';saveError.value='';return}
  localEditedBeforeLive=true;
  if(saving){pendingSave=true;return}
  saving=true;pendingSave=false;saveState.value='saving';saveError.value='';
  const generation=loadGeneration;const fileId=props.item.id;const sent=content.value;
  try{
    const result=await props.dataSource.saveContent({fileId,baseVersionId:baseVersionId.value,content:editorType.value.serialize({content:sent,properties:editorType.value.parse(sent).properties})});
    if(unmounted||generation!==loadGeneration||props.item.id!==fileId)return;
    if(liveController.isActive){baseVersionId.value=result.versionId;emit('saved',{...props.item,currentVersionId:result.versionId,updatedAt:new Date().toISOString()});return}
    if(result.status==='merged'){
      const next=rebase(sent,result.content,content.value);
      if(next===null){conflict.value={currentVersionId:result.versionId};saveState.value='conflict';return}
      baseVersionId.value=result.versionId;savedContent.value=result.content;
      if(next!==content.value)content.value=next;
      if(next!==result.content)pendingSave=true;
    }else{
      baseVersionId.value=result.versionId;savedContent.value=result.content;
      if(content.value!==sent)pendingSave=true;
    }
    saveState.value=pendingSave?'saving':result.status==='unchanged'?'saved':result.status;
    conflict.value=null;
    emit('saved',{...props.item,currentVersionId:result.versionId,updatedAt:new Date().toISOString()});
  }catch(cause){
    if(unmounted||generation!==loadGeneration||props.item.id!==fileId||liveController.isActive)return;
    const error=cause as Error&{code?:string;currentVersionId?:string;status?:number};
    if(error.code==='VERSION_CONFLICT'||error.status===409){conflict.value={currentVersionId:error.currentVersionId||''};saveState.value='conflict'}
    else{saveError.value=errorFormatter.format(cause);saveState.value='error'}
  }finally{
    saving=false;
    if(!unmounted&&pendingSave&&!conflict.value&&!liveController.isActive&&generation===loadGeneration)void saveNow();
  }
}
function applyEditorText(value:string){if(liveController.edit(value))return;content.value=value;queueSave()}
function showRestoreNotice(value:string){restoreNotice.value=value;clearTimeout(restoreNoticeTimer);restoreNoticeTimer=setTimeout(()=>restoreNotice.value='',4_000)}
function keepMine(){
  const update=remoteEdit.value;
  if(update){
    const next=rebase(update.after,update.before,content.value);
    if(next===null){remoteEditDraft.value=content.value;return}
    applyEditorText(next);remoteEdit.value=null;remoteEditShown.value=false;showRestoreNotice('Kept your edits and reverted Sulla’s change.');return;
  }
  if(conflict.value?.currentVersionId)baseVersionId.value=conflict.value.currentVersionId;
  conflict.value=null;void saveNow();
}
function useRemoteVersion(){
  const update=remoteEdit.value;if(!update)return;
  if(liveController.isActive){const writer=remoteEditIsSulla.value?'Sulla’s changes are already in the live document.':'Their changes are already in the live document.';remoteEdit.value=null;remoteEditShown.value=false;showRestoreNotice(writer);return;}
  const next=rebase(update.before,update.after,content.value);
  if(next===null){remoteEditDraft.value=content.value;applyEditorText(update.after)}else applyEditorText(next);
  remoteEdit.value=null;remoteEditShown.value=false;
  showRestoreNotice(remoteEditDraft.value===null?'Applied Sulla’s version and kept your other edits.':'Applied Sulla’s version; your overlapping edits are saved separately.');
}
function restoreRemoteDraft(){const draft=remoteEditDraft.value;if(draft===null)return;applyEditorText(draft);remoteEditDraft.value=null;showRestoreNotice('Restored your preserved edits.');}
async function restoreVersion(version:FilesVersion){
  if(restoring.value||readOnly.value||saving)return;
  const fileId=props.item.id;const generation=loadGeneration;const baseline=savedContent.value;restoring.value=true;clearTimeout(timer);
  try{
    await props.dataSource.restoreVersion(fileId,version.id,liveController.isActive?undefined:baseVersionId.value);
    if(generation!==loadGeneration||props.item.id!==fileId)return;
    const metadata=await props.dataSource.detail(fileId);if(generation!==loadGeneration||props.item.id!==fileId)return;
    const restoredVersion=metadata.version?.id;if(!restoredVersion)return;
    detail.value=metadata;baseVersionId.value=restoredVersion;
    if(liveController.isActive){showRestoreNotice(`Restored ${shortVersion(version.id)}. Your live edits are being kept.`);versions.value=await props.dataSource.history(fileId,restoredVersion);return;}
    const preview=await props.dataSource.preview(fileId,restoredVersion);if(generation!==loadGeneration||props.item.id!==fileId)return;
    const restored=decodeDocument(preview.data);const merged=rebase(baseline,restored,content.value);
    if(encodingReadOnly.value){showRestoreNotice('The restored file isn’t valid UTF-8 and remains read-only.');return;}
    if(merged===null){conflict.value={currentVersionId:restoredVersion};saveState.value='conflict';showRestoreNotice('Your in-flight edits were kept; resolve the overlapping restore change below.');return;}
    savedContent.value=restored;content.value=merged;saveState.value=merged===restored?'saved':'saving';
    if(merged!==restored){pendingSave=true;void saveNow();}
    showRestoreNotice(`Restored ${shortVersion(version.id)}. Your in-flight edits were kept.`);
    versions.value=await props.dataSource.history(fileId,restoredVersion);
  }catch(cause){saveError.value=errorFormatter.format(cause);saveState.value='error'}finally{restoring.value=false;}
}
async function reloadLatest(){const versionId=conflict.value?.currentVersionId||props.item.currentVersionId;await load(versionId)}
function insertMarkdown(value:string){area.value?.insertBlock?.(value);slashOpen.value=false}
async function toggleDrawer(value:'history'|'links'){drawer.value=drawer.value===value?null:value;if(!drawer.value)return;drawerLoading.value=true;try{if(value==='history')versions.value=await props.dataSource.history(props.item.id,baseVersionId.value);else detail.value=await props.dataSource.detail(props.item.id)}finally{drawerLoading.value=false}}
watch(()=>props.item.id,()=>{cancelTitle();closeMenus();renameError.value='';shareError.value='';shareTarget.value=null;drawer.value=null;void load()});watch(()=>props.reloadKey,(next,prev)=>{if(next===undefined||next===prev)return;void refreshInPlace()});onMounted(()=>{void load();document.addEventListener('pointerdown',outsideClick)});onBeforeUnmount(()=>{unmounted=true;document.removeEventListener('pointerdown',outsideClick);++loadGeneration;++refreshGeneration;++htmlSourceGeneration;const wasLiveActive=liveController.isActive;void liveController.closeAll();void teardownFilesApp(true);revokeRegularHtmlPreview();clearTimeout(bookmarkNoticeTimer);clearTimeout(restoreNoticeTimer);clearTimeout(timer);if(!wasLiveActive&&saveState.value==='saving'&&!readOnly.value&&(editorType.value.id!=='html'||htmlSourceLoaded.value))void saveNow()});
</script>
<style scoped>
.download-error{color:var(--editor-text);font-size:12px;max-width:24em;overflow-wrap:anywhere}
.source-warning{margin:10px auto 0;padding:8px 12px;max-width:820px;border-radius:8px;background:var(--bg-info);color:var(--text-secondary);font-size:12px;line-height:1.45}
.remote-edit-banner{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin:10px auto 0;padding:10px 12px;max-width:820px;border:1px solid var(--editor-line);border-radius:9px;background:var(--editor-card);font-size:12px}.remote-edit-copy{flex:1 1 260px}.remote-edit-copy span{color:var(--editor-muted)}.remote-edit-actions{display:flex;flex-wrap:wrap;gap:6px}.remote-edit-actions button{padding:5px 9px;border:1px solid var(--editor-line);border-radius:7px;background:var(--editor-card);color:var(--editor-text);cursor:pointer}.remote-edit-actions button.primary{border-color:var(--editor-accent);background:var(--editor-accent);color:white}.remote-edit-diff{flex:1 0 100%;max-height:240px;overflow:auto;margin:0;padding:8px;border-radius:6px;background:var(--editor-paper);font:12px/1.5 var(--font-mono);white-space:pre-wrap;overflow-wrap:anywhere}.remote-edit-diff del,.remote-edit-diff ins{display:block;text-decoration:none}.remote-edit-diff del{color:var(--status-error)}.remote-edit-diff ins{color:var(--status-success)}.restore-notice{margin:8px auto 0;max-width:820px;color:var(--editor-muted);font-size:12px}
.document-editor-shell{--editor-paper:var(--bg-page);--editor-card:var(--bg-surface);--editor-text:var(--text-primary);--editor-muted:var(--text-secondary);--editor-dim:var(--text-muted);--editor-line:var(--border-default);--editor-line2:var(--border-subtle);--editor-accent:var(--accent-primary);--editor-accent-soft:var(--bg-info);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;position:relative;height:100%;overflow:auto;background:var(--editor-paper);color:var(--editor-text)}
.editor-bar{position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:12px;padding:12px 22px;background:color-mix(in srgb,var(--editor-paper) 85%,transparent);backdrop-filter:blur(10px)}button{font:inherit}.back{display:flex;align-items:center;gap:4px;border:0;background:transparent;color:var(--editor-muted);font-size:13px;cursor:pointer}.back span{width:16px}.back :deep(svg),.icon-button :deep(svg),.slash-menu :deep(svg){fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;width:16px;height:16px}.file-switcher{display:flex;gap:2px;padding:3px;border:1px solid var(--editor-line);border-radius:10px;background:var(--editor-card);max-width:min(42vw,520px);overflow:auto}.file-switcher button{display:flex;gap:6px;align-items:center;padding:5px 12px;border:0;border-radius:7px;background:transparent;color:var(--editor-muted);white-space:nowrap;font-size:12px;cursor:pointer}.file-switcher button.active{background:var(--editor-text);color:var(--editor-card)}.type-mark{font-size:10px;font-weight:700}.bar-spacer{flex:1}.save-chip{display:flex;align-items:center;gap:6px;color:var(--editor-muted);font-size:12px;white-space:nowrap}.save-chip i{width:7px;height:7px;border-radius:50%;background:var(--status-success)}.save-chip.saving i{background:var(--status-warning)}.save-chip.conflict i,.save-chip.error i{background:var(--status-error)}.presence{display:flex}.presence span{display:grid;place-items:center;width:26px;height:26px;border:2px solid var(--editor-paper);border-radius:50%;background:var(--editor-accent);color:white;font-size:11px;font-weight:700}.presence span+span{margin-left:-8px;background:var(--editor-muted)}.icon-button{display:grid;place-items:center;width:32px;height:32px;padding:0;border:1px solid var(--editor-line);border-radius:9px;background:var(--editor-card);color:var(--editor-muted);cursor:pointer}.icon-button[aria-pressed=true]{color:var(--editor-accent);background:var(--editor-accent-soft)}.paper-sheet{position:relative;box-sizing:border-box;max-width:820px;width:100%;min-height:80vh;margin:18px auto 120px;padding:64px 96px 96px;border-radius:16px;background:var(--editor-card);box-shadow:0 1px 2px color-mix(in srgb,var(--editor-text) 4%,transparent),0 12px 40px color-mix(in srgb,var(--editor-text) 8%,transparent)}.cover{width:64px;height:6px;margin-bottom:28px;border-radius:3px;background:linear-gradient(90deg,var(--editor-accent),var(--accent-primary-hover))}.paper-sheet>h1{margin:0 0 6px;font-family:var(--font-display);font-size:40px;font-weight:700;line-height:1.2;letter-spacing:-.01em}.properties{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0 30px}.property{padding:3px 10px;border:1px solid var(--editor-line);border-radius:999px;color:var(--editor-muted);font-size:12px;background:transparent}button.property{cursor:pointer}button.property:disabled{cursor:default}.property b{color:var(--editor-text);font-weight:600}.property.readonly{color:var(--status-warning)}.slash-menu{position:fixed;z-index:30;width:320px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow:auto;padding:6px;border:1px solid var(--editor-line);border-radius:12px;background:var(--editor-card);box-shadow:0 16px 40px color-mix(in srgb,var(--editor-text) 14%,transparent)}.slash-menu h2{margin:8px 10px 4px;color:var(--editor-dim);font-family:inherit;font-weight:600;font-size:10.5px;letter-spacing:.08em;text-transform:uppercase}.slash-menu button{display:flex;align-items:center;gap:12px;width:100%;padding:7px 10px;border:0;border-radius:8px;background:transparent;color:var(--editor-text);text-align:left;cursor:pointer}.slash-menu button:hover:not(:disabled){background:var(--editor-accent-soft)}.slash-menu button:disabled{opacity:.48;cursor:default}.slash-menu button span{flex:none;background:var(--editor-card);display:grid;place-items:center;width:30px;height:30px;border:1px solid var(--editor-line);border-radius:7px;color:var(--editor-accent)}.slash-menu b{display:block;font-size:13.5px;font-weight:600}.slash-menu small{font-size:11.5px;color:var(--editor-dim)}.slash-menu button:focus-visible{outline:none;background:var(--editor-accent-soft)}.drawer{position:fixed;z-index:12;top:70px;right:22px;width:260px;box-sizing:border-box;font-size:12.5px;max-width:calc(100vw - 32px);max-height:calc(100vh - 90px);overflow:auto;padding:14px 16px;border:1px solid var(--editor-line);border-radius:14px;background:var(--editor-card);box-shadow:0 12px 40px color-mix(in srgb,var(--editor-text) 10%,transparent)}.drawer-heading{display:flex;align-items:center;justify-content:space-between}.drawer h2{margin:0 0 10px;color:var(--editor-dim);font-family:inherit;font-weight:600;font-size:10.5px;letter-spacing:.08em;text-transform:uppercase}.drawer-heading button{border:0;background:transparent;color:var(--editor-muted);font-size:16px;cursor:pointer;align-self:flex-start;opacity:.7}.drawer article{display:grid;grid-template-columns:auto 1fr;gap:3px 8px;padding:7px 0;border-bottom:1px solid var(--editor-line2);font-size:12.5px}.drawer article:last-child{border-bottom:0}.drawer article span{color:var(--editor-text)}.drawer article small{grid-column:1/-1;color:var(--editor-dim)}.conflict-banner{position:fixed;z-index:20;right:24px;bottom:24px;display:flex;align-items:center;gap:10px;padding:12px 14px;border:1px solid color-mix(in srgb,var(--status-warning) 40%,var(--editor-line));border-radius:10px;background:var(--editor-card);box-shadow:0 10px 30px color-mix(in srgb,var(--editor-text) 14%,transparent);font-size:12px}.conflict-banner span{color:var(--editor-muted)}.conflict-banner button{padding:5px 9px;border:1px solid var(--editor-line);border-radius:7px;background:var(--editor-card);cursor:pointer}.conflict-banner button.primary{border-color:var(--editor-accent);background:var(--editor-accent);color:white}.conflict-banner.error{border-color:color-mix(in srgb,var(--status-error) 40%,var(--editor-line))}
.editor-error-state{height:calc(100% - 57px);min-height:240px}
.title-button,.title-input{display:block;box-sizing:border-box;width:100%;margin:0;padding:0;border:0;border-radius:0;outline:none;background:transparent;color:var(--editor-text);font:inherit;letter-spacing:inherit;text-align:left}.title-button{cursor:text;overflow-wrap:anywhere}.title-button:not(:disabled):hover{color:var(--editor-accent)}.title-button:disabled{cursor:default;opacity:1}.title-input{box-shadow:0 1px var(--editor-accent);caret-color:var(--editor-accent)}.rename-error{font-size:12px;color:var(--status-error)}.more-wrap{position:relative}.more-menu{position:absolute;right:0;top:38px;min-width:130px;padding:6px;border:1px solid var(--editor-line);border-radius:10px;background:var(--editor-card);box-shadow:0 12px 32px var(--border-default)}.more-menu button{width:100%;padding:7px 10px;border:0;border-radius:6px;background:transparent;color:var(--editor-text);text-align:left;font-size:13px;cursor:pointer}.more-menu button:hover{background:var(--editor-accent-soft)}
.html-sheet{position:absolute;inset:0;display:flex;flex-direction:column;min-height:0;margin:0;padding:0;overflow:hidden}.document-editor-shell:has(.html-sheet){position:relative;height:100%;overflow:hidden}
.page-edge{position:absolute;top:24px;bottom:24px;width:14px;z-index:3;cursor:col-resize;touch-action:none}.page-edge.left{left:-7px}.page-edge.right{right:-7px}.page-edge::after{content:"";position:absolute;top:0;bottom:0;left:6px;width:2px;border-radius:2px;background:var(--editor-accent);opacity:0;transition:opacity .15s}.page-edge:hover::after,.page-edge.dragging::after{opacity:.55}
@media(max-width:900px){.paper-sheet{margin:10px 16px 80px;padding:46px 54px 72px}.presence{display:none}.editor-bar{padding:9px 12px}.file-switcher{max-width:35vw}}
.editor-context-menu{position:fixed;z-index:1000;min-width:170px;padding:5px;border:1px solid var(--editor-line);border-radius:9px;background:var(--editor-card);box-shadow:0 12px 32px color-mix(in srgb,var(--editor-text) 16%,transparent)}.editor-context-menu button{display:block;width:100%;padding:7px 9px;border:0;border-radius:5px;background:transparent;color:var(--editor-text);text-align:left;font:inherit;cursor:pointer}.editor-context-menu button:hover{background:var(--editor-accent-soft)}.editor-context-menu hr{border:0;border-top:1px solid var(--editor-line);margin:4px}.bookmark-notice{position:fixed;z-index:1001;right:24px;bottom:24px;display:flex;gap:12px;align-items:center;padding:10px 14px;border:1px solid var(--editor-line);border-radius:9px;background:var(--editor-card);box-shadow:0 8px 24px color-mix(in srgb,var(--editor-text) 14%,transparent);font-size:13px}.bookmark-notice button{border:0;background:transparent;color:var(--editor-accent);font:inherit;font-weight:600;cursor:pointer}
</style>

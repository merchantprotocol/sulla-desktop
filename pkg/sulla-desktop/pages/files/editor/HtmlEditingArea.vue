<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="html-builder-host">
    <div ref="host" class="html-builder-mount" />
    <Teleport
      v-if="toolbar"
      :to="toolbar"
    >
      <slot name="download" />
    </Teleport>
  </div>
</template>
<script setup lang="ts">
import { html } from '@codemirror/lang-html';
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { createEditor, textPatch, type EditorCollaboration } from './codeMirror';
import { HtmlSourceEditorAdapter } from './HtmlSourceEditorAdapter';
import { SheetDbPageFrameBridge } from '../sheet-pages/SheetDbPageFrameBridge';
import './html-builder/html-builder.css';
import './html-builder/html-builder.js';

type Peer={id:string;name:string;kind:'user'|'agent'};
type DashboardActionPayload={action:'send-prompt';prompt:string;mode?:'new-chat'|'prefill'};
type DashboardActionHostContext={userActivationActive:boolean;iframeFocused:boolean};
type FrameRenderState={frame:HTMLIFrameElement;useSavedUrl:boolean;previewUrl:string};
type RequestedHtmlSource={source:string;savedSource:string};
type SourceRequestCallback=()=>Promise<RequestedHtmlSource|null>|RequestedHtmlSource|null;
type SyncSourceOptions={hydrateOnly?:boolean;assetBaseUrl?:string;forceRender?:boolean};
type Builder={setFilePath:(value:string)=>void;setSource:(value:string)=>void;setSavedSource:(value:string)=>void;syncSource:(source:string,savedSource:string,options?:SyncSourceOptions)=>void;syncPreview?:(source:string,savedSource:string,previewUrl:string,options?:SyncSourceOptions)=>void;setPreviewUrl:(value:string)=>void;setAssetBaseUrl?:(value:string)=>void;setSandboxFlags:(value?:string,shouldRender?:boolean)=>void;reload:()=>void;setSaveState:(value:string)=>void;setPeers:(value:Peer[])=>void;setReadOnly:(value:boolean)=>void;setNavigationState:(canBack:boolean,canForward:boolean)=>void;showToast?:(message:string)=>void;destroy:()=>void};
type BuilderApi={mount:(host:HTMLElement,options:Record<string,unknown>)=>Builder};
declare global { var SullaHtmlBuilder:BuilderApi }
const props=defineProps<{modelValue:string;readOnly:boolean;live?:EditorCollaboration|null;fileName?:string;filePath?:string;saveState?:string;peers?:Peer[];onBack?:()=>void;onRename?:(name:string)=>Promise<void>|void;onHistory?:()=>void;onShare?:()=>void;onSave?:()=>Promise<void>|void;onCreateBookmark?:()=>Promise<void>|void;onRequestEdit?:SourceRequestCallback;onRequestSource?:SourceRequestCallback;sourceLoaded?:boolean;assetBaseUrl?:string;previewUrl?:string;savedSource?:string;reloadKey?:number;sandboxFlags?:string;onFrameMessage?:(event:MessageEvent)=>void;onFrameRender?:(state:FrameRenderState)=>void;onOpenInBrowser?:()=>void;onNavigate?:(href:string)=>void;onOpenExternal?:(href:string)=>void;canBack?:boolean;canForward?:boolean;onNavigateHistory?:(direction:'back'|'forward')=>void}>();
const emit=defineEmits<{'update:modelValue':[value:string]}>();
const toolbar = ref<HTMLElement>();
const host=ref<HTMLElement>();let builder:Builder|undefined;
const sheetPageBridge=new SheetDbPageFrameBridge();
let sourceEditorAdapter:HtmlSourceEditorAdapter|null=null;
function sourceEditorFactory(parent:HTMLElement,{value,readOnly,onChange}:{value:string;readOnly:boolean;onChange:(value:string)=>void}){
  sourceEditorAdapter?.destroy();
  sourceEditorAdapter=new HtmlSourceEditorAdapter({
    parent,
    value,
    readOnly,
    onChange,
    collab:props.live,
    extraExtensions:[html()],
    createEditorFn:createEditor,
    textPatchFn:textPatch,
  });
  return sourceEditorAdapter;
}
function setToolbar(element: HTMLElement) { toolbar.value = element }
function dashboardRejectionToast(reason: string): string {
  return reason === 'cooldown' || reason === 'rate-limited'
    ? 'Please wait a moment before sending another prompt.'
    : 'Could not send dashboard prompt to chat.';
}
function onPreviewBeforeLoad(): void {
  void Promise.resolve(ipcRenderer.invoke('dashboard-action:mark-ready')).catch(err => {
    console.warn('[HtmlEditingArea] dashboard-action:mark-ready failed:', err instanceof Error ? err.message : String(err));
  });
}
function onDashboardAction(payload: DashboardActionPayload, hostContext?: DashboardActionHostContext): void {
  void Promise.resolve(ipcRenderer.invoke('dashboard-action:send-prompt', payload, hostContext))
    .then(result => {
      if (result?.ok) return;
      const reason = typeof result?.reason === 'string' && result.reason ? result.reason : 'unknown';
      console.warn('[HtmlEditingArea] dashboard-action:send-prompt rejected:', reason);
      builder?.showToast?.(dashboardRejectionToast(reason));
    })
    .catch(err => {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn('[HtmlEditingArea] dashboard-action:send-prompt rejected:', reason);
      builder?.showToast?.(dashboardRejectionToast('ipc-error'));
    });
}
function handleFrameMessage(event:MessageEvent):void{props.onFrameMessage?.(event);sheetPageBridge.handleMessage(event)}
function handleFrameRender(state:FrameRenderState):void{sheetPageBridge.render(state.frame,state.useSavedUrl);props.onFrameRender?.(state)}
function mount(){if(!host.value)return;builder=globalThis.SullaHtmlBuilder.mount(host.value,{onToolbarChange: setToolbar, source:props.modelValue,savedSource:props.savedSource??props.modelValue,previewUrl:props.previewUrl,sandboxFlags:props.sandboxFlags,onFrameMessage:handleFrameMessage,onFrameRender:handleFrameRender,fileName:props.fileName,filePath:props.filePath,readOnly:props.readOnly,saveState:props.saveState,peers:props.peers,sourceEditorFactory,onChange:(value:string)=>emit('update:modelValue',value),onBack:props.onBack,onRename:props.onRename,onHistory:props.onHistory,onShare:props.onShare,onSave:props.onSave,onCreateBookmark:props.onCreateBookmark,onRequestEdit:props.onRequestEdit,onRequestSource:props.onRequestSource,assetBaseUrl:props.assetBaseUrl,onOpenInBrowser:props.onOpenInBrowser,onNavigate:props.onNavigate,onOpenExternal:props.onOpenExternal,canBack:props.canBack,canForward:props.canForward,onNavigateHistory:props.onNavigateHistory,onPreviewBeforeLoad,onDashboardAction})}
onMounted(mount);onBeforeUnmount(()=>{sheetPageBridge.dispose();builder?.destroy();sourceEditorAdapter=null;});
watch(()=>props.live,next=>{sourceEditorAdapter?.rebindLive(next);});
watch(()=>[props.modelValue,props.savedSource,props.previewUrl,props.assetBaseUrl,props.sandboxFlags,props.sourceLoaded] as const,([source,saved,nextPreviewUrl,nextAssetBaseUrl,nextSandboxFlags,nextSourceLoaded],previous)=>{if(!builder)return;const resolvedSaved=saved??source;const resolvedUrl=nextPreviewUrl??'';const resolvedAssetBase=nextAssetBaseUrl??'';const prevSource=previous?.[0];const prevSaved=previous?.[1]??prevSource;const prevUrl=previous?.[2]??'';const prevAssetBaseUrl=previous?.[3];const prevResolvedAssetBase=prevAssetBaseUrl??'';const prevSandboxFlags=previous?.[4];const prevSourceLoaded=previous?.[5];const sandboxChanged=nextSandboxFlags!==prevSandboxFlags;const assetBaseUrlChanged=resolvedAssetBase!==prevResolvedAssetBase;const previewChanged=source!==prevSource||resolvedSaved!==prevSaved||resolvedUrl!==prevUrl||assetBaseUrlChanged;const willUseSyncPreview=previewChanged&&typeof builder.syncPreview==='function';if(sandboxChanged)builder.setSandboxFlags(nextSandboxFlags,!willUseSyncPreview);if(!previewChanged)return;const hydrateOnly=!sandboxChanged&&!assetBaseUrlChanged&&prevSourceLoaded===false&&nextSourceLoaded===true&&resolvedUrl===prevUrl&&source===resolvedSaved&&Boolean(resolvedUrl);const syncOpts:SyncSourceOptions={};if(hydrateOnly)syncOpts.hydrateOnly=true;if(nextAssetBaseUrl!==undefined||prevResolvedAssetBase!=='')syncOpts.assetBaseUrl=resolvedAssetBase;if(willUseSyncPreview&&sandboxChanged)syncOpts.forceRender=true;const hasSyncOpts=Object.keys(syncOpts).length>0;if(typeof builder.syncPreview==='function'){if(hasSyncOpts)builder.syncPreview(source,resolvedSaved,resolvedUrl,syncOpts);else builder.syncPreview(source,resolvedSaved,resolvedUrl);return}if(hydrateOnly)builder.syncSource(source,resolvedSaved,{hydrateOnly:true});else builder.syncSource(source,resolvedSaved);if(resolvedUrl!==prevUrl)builder.setPreviewUrl(resolvedUrl);if(assetBaseUrlChanged)builder.setAssetBaseUrl?.(resolvedAssetBase)});watch(()=>props.reloadKey,(next,prev)=>{if(next!==undefined&&next!==prev)builder?.reload()});watch(()=>props.filePath,value=>builder?.setFilePath(value??''));watch(()=>props.readOnly,value=>builder?.setReadOnly(value));watch(()=>props.saveState,value=>builder?.setSaveState(value==='merged'?'saved':value||'saved'));watch(()=>props.peers,value=>builder?.setPeers(value||[]));watch(()=>[props.canBack,props.canForward],()=>builder?.setNavigationState(Boolean(props.canBack),Boolean(props.canForward)));
</script>
<style scoped>.html-builder-host{position:relative;flex:1;min-height:0;width:100%;height:100%}.html-builder-mount{position:absolute;inset:0;min-height:0}</style>

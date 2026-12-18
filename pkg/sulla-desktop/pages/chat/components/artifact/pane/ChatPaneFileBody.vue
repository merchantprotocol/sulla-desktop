<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="cpane-file" :class="{ 'cpane-file--fill': fills }">
    <FilesAppFrame
      v-if="isGrantedFilesApp && filesAppInspect"
      :file-id="activeFileId"
      :inspect="filesAppInspect"
      :ipc="filesAppIpc"
      :page-updated="pageUpdated"
      @allow="allowFilesApp"
      @deny="denyFilesApp"
      @revoke="revokeFilesApp"
      @reload-page="handleReloadFilesApp"
      @open-external="openExternalUrl"
      @navigated="handleFilesAppNavigated"
      @session-revoked="handleFilesAppSessionRevoked"
    />
    <template v-else>
      <FilesAppTrustBanner
        v-if="showFilesAppBanner && filesAppInspect"
        :inspect="filesAppInspect"
        :busy="filesAppBusy"
        :error="filesAppError"
        @allow="allowFilesApp"
        @deny="denyFilesApp"
        @revoke="revokeFilesApp"
      />
      <ChatPaneNotice v-if="!view" tone="loading" message="Loading preview…" />
      <ChatPaneNotice v-else-if="view.status === 'notice'" :tone="view.reason === 'empty' ? 'info' : 'error'" :message="view.message">
        <button v-if="view.canOpenInTab" type="button" @click="emit('open-in-tab')">Open in tab</button>
        <button v-if="view.reason === 'error' || view.reason === 'offline'" type="button" @click="reload">Try again</button>
      </ChatPaneNotice>
      <template v-else-if="view.status === 'ready'">
        <div v-if="view.body.kind === 'html'" class="cpane-html-wrap">
          <div class="cpane-html-bar" role="toolbar" :aria-label="'Preview controls for ' + view.document.name">
            <button
              class="cpane-html-action"
              type="button"
              :aria-label="'Desktop width for ' + view.document.name"
              title="Desktop width"
              :aria-pressed="htmlView === 'desktop'"
              @click="htmlView = 'desktop'"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="8" rx="1.5" /><path d="M6 13.5h4" /></svg><span>Desktop</span>
            </button>
            <button
              class="cpane-html-action"
              type="button"
              :aria-label="'Phone width for ' + view.document.name"
              title="Phone width"
              :aria-pressed="htmlView === 'phone'"
              @click="htmlView = 'phone'"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4.5" y="2" width="7" height="12" rx="1.5" /><path d="M7.3 12h1.4" /></svg><span>Phone</span>
            </button>
            <span class="cpane-html-spacer" />
            <button
              class="cpane-html-action"
              type="button"
              :aria-label="'Full screen preview of ' + view.document.name"
              title="Full screen"
              @click="openHtmlFullscreen"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2.5H2.5V6M10 2.5h3.5V6M6 13.5H2.5V10M10 13.5h3.5V10" /></svg><span>Full screen</span>
            </button>
          </div>
          <InlineHtmlPreview
            ref="htmlPreviewComponent"
            :key="'html-' + view.document.versionId"
            class="cpane-html"
            :file-id="view.document.fileId"
            :name="view.document.name"
            :path="view.document.path"
            :source="view.body.source"
            :asset-base-url="view.body.assetBaseUrl"
            :view="htmlView"
            @open-in-tab="emit('open-in-tab')"
          />
        </div>
        <div v-else-if="view.body.kind === 'image'" class="cpane-well cpane-image">
          <InlineImagePreview
            :key="'image-' + view.document.versionId"
            :file-id="view.document.fileId"
            :name="view.document.name"
            :path="view.document.path"
            :bytes="view.body.bytes"
            :mime-type="view.body.mimeType"
            :alt-text="view.document.name"
            @open-in-tab="emit('open-in-tab')"
          />
        </div>
        <ChatPanePdfBody
          v-else-if="view.body.kind === 'pdf'"
          :key="'pdf-' + view.document.versionId"
          :bytes="view.body.bytes"
          :loader="view.body.loader"
          @open-in-tab="emit('open-in-tab')"
        />
        <div v-else-if="view.body.kind === 'media'" class="cpane-well cpane-media">
          <audio v-if="view.body.mediaType === 'audio'" :key="'audio-' + view.document.versionId" :src="view.body.source" :aria-label="'Audio: ' + view.document.name" controls preload="metadata" />
          <video v-else :key="'video-' + view.document.versionId" :src="view.body.source" :aria-label="'Video: ' + view.document.name" controls preload="metadata" playsinline />
        </div>
        <div v-else class="cpane-text">
          <InlineTextPreview
            :key="'text-' + view.document.versionId"
            :kind="view.body.textKind"
            :content="view.body.content"
            :file-name="view.document.name"
            :version-token="view.document.versionId"
            :authorized="true"
            :complete="!view.body.truncated"
          />
        </div>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';

import InlineHtmlPreview from '@pkg/pages/chat/components/files/InlineHtmlPreview.vue';
import InlineImagePreview from '@pkg/pages/chat/components/files/InlineImagePreview.vue';
import InlineTextPreview from '@pkg/pages/chat/components/files/inline/InlineTextPreview.vue';
import type { ChatPaneBodyMeta } from '@pkg/pages/chat/services/pane/ChatPaneBodyMeta';
import type { ChatPaneFileDocument, ChatPaneFileView } from '@pkg/pages/chat/services/pane/ChatPaneFileLoader';
import type { ChatPaneServices } from '@pkg/pages/chat/services/pane/ChatPaneServices';
import FilesAppFrame from '@pkg/pages/files/apps/FilesAppFrame.vue';
import { FilesAppIpcClient } from '@pkg/pages/files/apps/FilesAppIpcClient';
import FilesAppTrustBanner from '@pkg/pages/files/apps/FilesAppTrustBanner.vue';
import type { FilesAppInspectResult } from '@pkg/shared/filesAppBridge';

import ChatPaneNotice from './ChatPaneNotice.vue';
import ChatPanePdfBody from './ChatPanePdfBody.vue';

const props = defineProps<{ fileId: string; services: ChatPaneServices }>();
const emit = defineEmits<{ meta: [meta: ChatPaneBodyMeta]; 'active-file': [fileId: string]; 'open-in-tab': [] }>();

type ShownView = Exclude<ChatPaneFileView, { status: 'cancelled' }>;
const view = shallowRef<ShownView | null>(null);
const activeFileId = ref(props.fileId);
const htmlView = ref<'desktop' | 'phone'>('desktop');
const htmlPreviewComponent = ref<InstanceType<typeof InlineHtmlPreview> | null>(null);
const filesAppIpc = new FilesAppIpcClient();
const filesAppInspect = shallowRef<FilesAppInspectResult | null>(null);
const filesAppBusy = ref(false);
const filesAppError = ref('');
const pageUpdated = ref(false);

const isGrantedFilesApp = computed(() => Boolean(
  filesAppInspect.value?.hasManifest
  && filesAppInspect.value.valid
  && filesAppInspect.value.pageAllowed
  && filesAppInspect.value.grantStatus === 'granted',
));
const showFilesAppBanner = computed(() => Boolean(
  filesAppInspect.value && (filesAppInspect.value.hasManifest || filesAppInspect.value.rootFolderRejectedReason),
));
const fills = computed(() => (
  isGrantedFilesApp.value
  || (view.value?.status === 'ready' && view.value.body.kind === 'html')
));
watch(() => props.fileId, () => { htmlView.value = 'desktop'; });
function openHtmlFullscreen(event: MouseEvent): void {
  htmlPreviewComponent.value?.openFullscreen(event.currentTarget as HTMLElement);
}
const watcher = props.services.createFileWatcher();
const requestId = `pane-${ crypto.randomUUID() }`;
let releaseCurrent: () => void = () => undefined;
let sequence = 0;
let disposed = false;

function isHtmlDocument(document?: ChatPaneFileDocument): boolean {
  if (!document) return false;
  if (/\.html?$/i.test(document.name) || /\.html?$/i.test(document.path)) return true;
  return /^text\/html\b/i.test(document.mime);
}

function isHtmlCandidate(next: ShownView): boolean {
  if (next.status === 'ready' && next.body.kind === 'html') return true;
  if (next.status === 'notice' && next.reason === 'too-large' && isHtmlDocument(next.document)) return true;
  return false;
}

async function inspectFilesApp(fileId: string): Promise<FilesAppInspectResult | null> {
  if (!filesAppIpc.isAvailable()) return null;
  try {
    const result = await filesAppIpc.inspect(fileId);
    if (!result.ok) return null;
    if (result.data.hasManifest || result.data.rootFolderRejectedReason) {
      return result.data;
    }
    return null;
  } catch {
    return null;
  }
}

function watchActiveDocument(fileId: string, versionId: string): void {
  if (!versionId) {
    watcher.stop();
    return;
  }
  watcher.watch(fileId, versionId, nextVersion => {
    if (isGrantedFilesApp.value && nextVersion !== 'deleted') {
      // Non-destructive update indicator: never auto-remount a live Files App iframe.
      pageUpdated.value = true;
      return;
    }
    void load(activeFileId.value);
  });
}

async function load(targetFileId = activeFileId.value): Promise<void> {
  const mine = ++sequence;
  activeFileId.value = targetFileId;
  const result = await props.services.fileLoader.load(targetFileId, requestId);
  if (disposed || mine !== sequence || result.view.status === 'cancelled') {
    result.release();
    return;
  }

  let nextInspect: FilesAppInspectResult | null = null;
  if (isHtmlCandidate(result.view)) {
    nextInspect = await inspectFilesApp(targetFileId);
    if (disposed || mine !== sequence) {
      result.release();
      return;
    }
  }

  const granted = Boolean(
    nextInspect?.hasManifest
    && nextInspect.valid
    && nextInspect.pageAllowed
    && nextInspect.grantStatus === 'granted',
  );

  // Swap only once the new version is ready, so a live refresh never flashes a blank pane.
  const previousRelease = releaseCurrent;
  if (granted) {
    result.release();
    releaseCurrent = () => undefined;
  } else {
    releaseCurrent = result.release;
  }
  filesAppInspect.value = nextInspect;
  pageUpdated.value = false;
  view.value = result.view;
  previousRelease();
  publishMeta(result.view, granted);

  const document = 'document' in result.view ? result.view.document : undefined;
  const deleted = result.view.status === 'notice' && result.view.reason === 'deleted';
  if (document?.versionId && !deleted) watchActiveDocument(targetFileId, document.versionId);
  else watcher.stop();
}

function reload(): void {
  view.value = null;
  void load(activeFileId.value);
}

function publishMeta(next: ShownView, grantedFilesApp = false): void {
  const document = 'document' in next ? next.document : undefined;
  if (!document) {
    emit('meta', { canOpenInTab: false });
    return;
  }
  const kind = next.status === 'ready' ? next.body.kind : undefined;
  const icon = kind === 'pdf' || /\.pdf$/i.test(document.name) ? 'pdf' : kind === 'image' ? 'image' : kind === 'media' ? 'media' : 'document';
  emit('meta', {
    name:         document.name,
    location:     document.path,
    updatedAt:    document.updatedAt ?? null,
    icon,
    canOpenInTab: grantedFilesApp || next.status === 'ready' || next.canOpenInTab,
  });
}

async function allowFilesApp(): Promise<void> {
  const inspected = filesAppInspect.value;
  if (!inspected?.manifestSha256 || filesAppBusy.value) return;
  filesAppBusy.value = true;
  filesAppError.value = '';
  try {
    const result = await filesAppIpc.grant({
      collectionId:   inspected.collectionId,
      rootFolder:     inspected.rootFolder,
      manifestSha256: inspected.manifestSha256,
    });
    if (disposed) return;
    if (!result.ok) {
      filesAppError.value = result.error;
      return;
    }
    const refreshed = await inspectFilesApp(activeFileId.value);
    if (disposed) return;
    filesAppInspect.value = refreshed;
    pageUpdated.value = false;
    if (refreshed?.grantStatus === 'granted') {
      releaseCurrent();
      releaseCurrent = () => undefined;
      if (view.value) publishMeta(view.value, true);
    }
  } finally {
    if (!disposed) filesAppBusy.value = false;
  }
}

async function denyFilesApp(): Promise<void> {
  const inspected = filesAppInspect.value;
  if (!inspected?.manifestSha256 || filesAppBusy.value) return;
  filesAppBusy.value = true;
  filesAppError.value = '';
  try {
    const result = await filesAppIpc.deny({
      collectionId:   inspected.collectionId,
      rootFolder:     inspected.rootFolder,
      manifestSha256: inspected.manifestSha256,
    });
    if (disposed) return;
    if (!result.ok) {
      filesAppError.value = result.error;
      return;
    }
    filesAppInspect.value = await inspectFilesApp(activeFileId.value);
  } finally {
    if (!disposed) filesAppBusy.value = false;
  }
}

async function revokeFilesApp(): Promise<void> {
  const inspected = filesAppInspect.value;
  if (!inspected || filesAppBusy.value) return;
  filesAppBusy.value = true;
  filesAppError.value = '';
  try {
    const result = await filesAppIpc.revoke({
      collectionId: inspected.collectionId,
      rootFolder:   inspected.rootFolder,
    });
    if (disposed) return;
    if (!result.ok) {
      filesAppError.value = result.error;
      return;
    }
    pageUpdated.value = false;
    await load(activeFileId.value);
  } finally {
    if (!disposed) filesAppBusy.value = false;
  }
}

function handleReloadFilesApp(): void {
  pageUpdated.value = false;
}

function handleFilesAppSessionRevoked(): void {
  pageUpdated.value = false;
  void load(activeFileId.value);
}

async function handleFilesAppNavigated(target: { fileId: string; name: string; path: string }): Promise<void> {
  activeFileId.value = target.fileId;
  pageUpdated.value = false;
  emit('active-file', target.fileId);
  emit('meta', {
    name:         target.name,
    location:     target.path,
    icon:         'document',
    canOpenInTab: true,
  });
  const refreshed = await inspectFilesApp(target.fileId);
  if (disposed || activeFileId.value !== target.fileId) return;
  if (refreshed) {
    filesAppInspect.value = refreshed;
  }
  watcher.stop();
  const nextResult = await props.services.fileLoader.load(target.fileId, requestId);
  nextResult.release();
  if (disposed || activeFileId.value !== target.fileId) return;
  const document = 'document' in nextResult.view ? nextResult.view.document : undefined;
  if (document?.versionId) {
    watchActiveDocument(target.fileId, document.versionId);
  }
}

function openExternalUrl(href: string): void {
  void props.services.tabs.openUrl(href);
}

onMounted(() => { void load(props.fileId) });
onBeforeUnmount(() => {
  disposed = true;
  watcher.stop();
  props.services.fileLoader.cancel(requestId);
  releaseCurrent();
});
</script>

<style scoped>
.cpane-file.cpane-file--fill { flex: 1 1 0; min-height: 0; }
.cpane-html-wrap { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.cpane-html-bar { display: flex; flex: none; align-items: center; gap: 4px; height: 38px; padding: 0 12px; border-bottom: 1px solid var(--border-subtle); background: var(--bg-surface); }
.cpane-html-spacer { flex: 1; }
.cpane-html-action { display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-width: 28px; height: 28px; padding: 0 8px; border: 0; border-radius: 7px; background: transparent; color: var(--text-secondary); cursor: pointer; font: inherit; font-size: 12px; white-space: nowrap; }
.cpane-html-action:hover { background: var(--bg-surface-hover); color: var(--text-primary); }
.cpane-html-action:focus-visible { outline: 2px solid var(--accent-primary); outline-offset: 1px; }
.cpane-html-action[aria-pressed='true'] { background: color-mix(in srgb, var(--accent-primary) 12%, var(--bg-surface)); color: var(--primary-color-text-override, var(--accent-primary)); }
.cpane-html-action svg { width: 15px; height: 15px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
.cpane-html { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.cpane-html :deep(.html-stage) { flex: 1; min-height: 0; background: var(--bg-page); }
.cpane-html :deep(.html-stage.view-desktop webview) { height: 100%; min-height: 0; }
.cpane-html :deep(.html-stage.view-phone) { overflow: auto; background: var(--bg-surface-alt); }
.cpane-html :deep(.html-stage.view-phone webview) { height: min(760px, calc(100% - 16px)); min-height: 560px; }
.cpane-file { display: flex; flex: 1 0 auto; flex-direction: column; }
.cpane-well { display: flex; flex: 1 0 auto; align-items: flex-start; justify-content: center; padding: 28px; background: var(--bg-surface-alt); }
.cpane-image :deep(.inline-image-preview) { background: transparent; }
.cpane-image :deep(.image-trigger) { max-height: none; background: transparent; }
.cpane-image :deep(.image-trigger img) { max-width: 100%; max-height: calc(100vh - 200px); margin: auto; object-fit: contain; }
.cpane-media audio { width: min(640px, 100%); }
.cpane-media video { width: 100%; max-height: calc(100vh - 200px); background: #000; }
.cpane-text { max-width: 1040px; margin: auto; padding: 32px clamp(16px, 4cqw, 64px); }
@container cpane (max-width: 600px) {
  .cpane-well { padding: 10px; }
  .cpane-text { padding: 24px 12px; }
}
</style>

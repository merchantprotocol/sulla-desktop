<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="cpane-file" :class="{ 'cpane-file--fill': fills }">
    <FilesAppFrame
      v-if="isInteractiveFilesApp && filesAppInspect"
      :key="`${props.fileId}:${filesAppMountEpoch}`"
      :file-id="activeFileId"
      :inspect="filesAppInspect"
      :ipc="filesAppIpc"
      @open-external="openExternalUrl"
      @navigated="handleFilesAppNavigated"
      @session-revoked="handleFilesAppSessionRevoked"
      @open-failed="handleFilesAppOpenFailed"
    />
    <template v-else>
      <ChatPaneNotice v-if="!view" tone="loading" message="Loading preview…" />
      <ChatPaneNotice v-else-if="view.status === 'notice'" :tone="view.reason === 'empty' ? 'info' : 'error'" :message="view.message">
        <button v-if="view.canOpenInTab" type="button" @click="emit('open-in-tab')">Open in tab</button>
        <button v-if="view.reason === 'error' || view.reason === 'offline'" type="button" @click="reload">Try again</button>
      </ChatPaneNotice>
      <template v-else-if="view.status === 'ready'">
        <InlineHtmlPreview
          v-if="view.body.kind === 'html'"
          :key="'html-' + view.document.versionId"
          class="cpane-html"
          :file-id="view.document.fileId"
          :name="view.document.name"
          :path="view.document.path"
          :source="view.body.source"
          :asset-base-url="view.body.assetBaseUrl"
          view="desktop"
          @open-in-tab="emit('open-in-tab')"
        />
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
import type { FilesAppInspectResult, FilesAppSessionRevokedEvent } from '@pkg/shared/filesAppBridge';

import ChatPaneNotice from './ChatPaneNotice.vue';
import ChatPanePdfBody from './ChatPanePdfBody.vue';

const props = defineProps<{ fileId: string; services: ChatPaneServices }>();
const emit = defineEmits<{ meta: [meta: ChatPaneBodyMeta]; 'active-file': [fileId: string]; 'open-in-tab': [] }>();

type ShownView = Exclude<ChatPaneFileView, { status: 'cancelled' }>;
const view = shallowRef<ShownView | null>(null);
const activeFileId = ref(props.fileId);
const filesAppIpc = new FilesAppIpcClient();
const filesAppInspect = shallowRef<FilesAppInspectResult | null>(null);
const filesAppMountEpoch = ref(0);
const filesAppOpenFailed = ref(false);

const isInteractiveFilesApp = computed(() => Boolean(
  !filesAppOpenFailed.value
  && filesAppInspect.value?.hasManifest
  && filesAppInspect.value.valid
  && filesAppInspect.value.pageAllowed,
));
const fills = computed(() => (
  isInteractiveFilesApp.value
  || (view.value?.status === 'ready' && view.value.body.kind === 'html')
));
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
    if (result.data.hasManifest && result.data.valid && result.data.pageAllowed) {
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
    if (isInteractiveFilesApp.value && nextVersion !== 'deleted') return;
    void load(activeFileId.value);
  });
}

async function load(targetFileId = activeFileId.value, options?: { allowInteractive?: boolean }): Promise<void> {
  const mine = ++sequence;
  activeFileId.value = targetFileId;
  const result = await props.services.fileLoader.load(targetFileId, requestId);
  if (disposed || mine !== sequence || result.view.status === 'cancelled') {
    result.release();
    return;
  }

  const allowInteractive = options?.allowInteractive !== false;
  let nextInspect: FilesAppInspectResult | null = null;
  if (allowInteractive && isHtmlCandidate(result.view)) {
    nextInspect = await inspectFilesApp(targetFileId);
    if (disposed || mine !== sequence) {
      result.release();
      return;
    }
  }

  const interactive = Boolean(
    allowInteractive
    && nextInspect?.hasManifest
    && nextInspect.valid
    && nextInspect.pageAllowed,
  );

  // Keep the fallback preview grant alive so @open-failed can fall back cleanly
  // to read-only InlineHtmlPreview with working relative assets.
  const previousRelease = releaseCurrent;
  releaseCurrent = result.release;
  filesAppOpenFailed.value = !allowInteractive;
  filesAppInspect.value = interactive ? nextInspect : null;
  view.value = result.view;
  previousRelease();
  publishMeta(result.view, interactive);

  const document = 'document' in result.view ? result.view.document : undefined;
  const deleted = result.view.status === 'notice' && result.view.reason === 'deleted';
  if (document?.versionId && !deleted) watchActiveDocument(targetFileId, document.versionId);
  else watcher.stop();
}

function reload(): void {
  view.value = null;
  filesAppOpenFailed.value = false;
  filesAppInspect.value = null;
  filesAppMountEpoch.value += 1;
  void load(activeFileId.value);
}

function publishMeta(next: ShownView, interactiveFilesApp = false): void {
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
    canOpenInTab: interactiveFilesApp || next.status === 'ready' || next.canOpenInTab,
  });
}

function fallbackToReadOnlyPreview(): void {
  filesAppOpenFailed.value = true;
  if (view.value) {
    publishMeta(view.value, false);
  }
  const currentDocId = view.value && 'document' in view.value ? view.value.document?.fileId : undefined;
  if (!view.value || currentDocId !== activeFileId.value) {
    void load(activeFileId.value, { allowInteractive: false });
  }
}

function handleFilesAppOpenFailed(): void {
  fallbackToReadOnlyPreview();
}

function handleFilesAppSessionRevoked(reason?: FilesAppSessionRevokedEvent['reason']): void {
  if (reason === 'closed' || reason === 'shutdown') {
    filesAppInspect.value = null;
    fallbackToReadOnlyPreview();
    return;
  }
  filesAppOpenFailed.value = false;
  filesAppInspect.value = null;
  filesAppMountEpoch.value += 1;
  void load(activeFileId.value);
}

async function handleFilesAppNavigated(target: { fileId: string; name: string; path: string }): Promise<void> {
  const mountEpoch = filesAppMountEpoch.value;
  activeFileId.value = target.fileId;
  filesAppOpenFailed.value = false;
  emit('active-file', target.fileId);
  emit('meta', {
    name:         target.name,
    location:     target.path,
    icon:         'document',
    canOpenInTab: true,
  });
  const refreshed = await inspectFilesApp(target.fileId);
  if (disposed || activeFileId.value !== target.fileId || filesAppMountEpoch.value !== mountEpoch) return;
  if (refreshed) {
    filesAppInspect.value = refreshed;
  }
  watcher.stop();
  const nextResult = await props.services.fileLoader.load(target.fileId, requestId);
  nextResult.release();
  if (disposed || activeFileId.value !== target.fileId || filesAppMountEpoch.value !== mountEpoch) return;
  const document = 'document' in nextResult.view ? nextResult.view.document : undefined;
  if (document?.versionId) {
    watchActiveDocument(target.fileId, document.versionId);
  }
}

function openExternalUrl(href: string): void {
  void props.services.tabs.openUrl(href);
}

watch(
  () => props.fileId,
  nextFileId => {
    if (!nextFileId || nextFileId === activeFileId.value) return;
    filesAppOpenFailed.value = false;
    filesAppInspect.value = null;
    filesAppMountEpoch.value += 1;
    void load(nextFileId);
  },
);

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
.cpane-html { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.cpane-html :deep(.html-stage) { flex: 1; min-height: 0; background: var(--bg-page); }
.cpane-html :deep(.html-stage webview) { height: 100%; min-height: 0; }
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

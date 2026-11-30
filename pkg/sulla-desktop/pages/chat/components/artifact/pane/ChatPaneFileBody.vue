<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="cpane-file" :class="{ 'cpane-file--fill': fills }">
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
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowRef } from 'vue';

import InlineHtmlPreview from '@pkg/pages/chat/components/files/InlineHtmlPreview.vue';
import InlineImagePreview from '@pkg/pages/chat/components/files/InlineImagePreview.vue';
import InlineTextPreview from '@pkg/pages/chat/components/files/inline/InlineTextPreview.vue';
import type { ChatPaneBodyMeta } from '@pkg/pages/chat/services/pane/ChatPaneBodyMeta';
import type { ChatPaneFileView } from '@pkg/pages/chat/services/pane/ChatPaneFileLoader';
import type { ChatPaneServices } from '@pkg/pages/chat/services/pane/ChatPaneServices';

import ChatPaneNotice from './ChatPaneNotice.vue';
import ChatPanePdfBody from './ChatPanePdfBody.vue';

const props = defineProps<{ fileId: string; services: ChatPaneServices }>();
const emit = defineEmits<{ meta: [meta: ChatPaneBodyMeta]; 'open-in-tab': [] }>();

type ShownView = Exclude<ChatPaneFileView, { status: 'cancelled' }>;
const view = shallowRef<ShownView | null>(null);
const fills = computed(() => view.value?.status === 'ready' && view.value.body.kind === 'html');
const watcher = props.services.createFileWatcher();
const requestId = `pane-${ crypto.randomUUID() }`;
let releaseCurrent: () => void = () => undefined;
let sequence = 0;
let disposed = false;

async function load(): Promise<void> {
  const mine = ++sequence;
  const result = await props.services.fileLoader.load(props.fileId, requestId);
  if (disposed || mine !== sequence || result.view.status === 'cancelled') {
    result.release();
    return;
  }
  // Swap only once the new version is ready, so a live refresh never flashes a blank pane.
  const previousRelease = releaseCurrent;
  releaseCurrent = result.release;
  view.value = result.view;
  previousRelease();
  publishMeta(result.view);
  const document = 'document' in result.view ? result.view.document : undefined;
  const deleted = result.view.status === 'notice' && result.view.reason === 'deleted';
  if (document?.versionId && !deleted) watcher.watch(props.fileId, document.versionId, () => { void load() });
  else watcher.stop();
}

function reload(): void {
  view.value = null;
  void load();
}

function publishMeta(next: ShownView): void {
  const document = 'document' in next ? next.document : undefined;
  if (!document) {
    emit('meta', { canOpenInTab: false });
    return;
  }
  const kind = next.status === 'ready' ? next.body.kind : undefined;
  const icon = kind === 'pdf' || /\.pdf$/i.test(document.name) ? 'pdf' : kind === 'image' ? 'image' : kind === 'media' ? 'media' : 'document';
  emit('meta', { name: document.name, location: document.path, updatedAt: document.updatedAt ?? null, icon, canOpenInTab: next.status === 'ready' || next.canOpenInTab });
}

onMounted(() => { void load() });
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

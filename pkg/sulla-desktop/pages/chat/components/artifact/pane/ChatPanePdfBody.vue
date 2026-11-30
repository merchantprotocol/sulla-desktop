<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="cpane-pdf" tabindex="-1" @keydown="onKeyDown">
    <div class="cpane-tools">
      <span :class="{ 'cpane-space': pageCount <= 1 }" aria-live="polite">{{ pageLabel }}</span>
      <template v-if="pageCount > 1">
        <button class="cpane-tool" type="button" aria-label="Previous page" :disabled="pageNumber <= 1" @click="previous">‹</button>
        <button class="cpane-tool" type="button" aria-label="Next page" :disabled="pageNumber >= pageCount" @click="next">›</button>
        <span class="cpane-space" />
      </template>
      <button class="cpane-tool" type="button" aria-label="Zoom out" :disabled="!canZoomOut" @click="zoomOut">−</button>
      <output>{{ zoomValue }}%</output>
      <button class="cpane-tool" type="button" aria-label="Zoom in" :disabled="!canZoomIn" @click="zoomIn">+</button>
    </div>
    <div class="cpane-paperwell">
      <div v-if="loader" class="cpane-paper" :style="{ zoom: zoomValue / ChatPaneZoom.MAX }">
        <InlinePdfPreview ref="preview" :bytes="bytes" :document-loader="loader" @state-change="onState" />
      </div>
      <ChatPaneNotice v-else tone="error" message="This PDF preview is unavailable. Open it in a tab to view it.">
        <button type="button" @click="emit('open-in-tab')">Open in tab</button>
      </ChatPaneNotice>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';

import InlinePdfPreview from '@pkg/pages/chat/components/files/InlinePdfPreview.vue';
import type { InlinePdfDocumentLoader, InlinePdfPreviewState } from '@pkg/pages/chat/components/files/inlinePdfPreviewController';
import { ChatPaneZoom } from '@pkg/pages/chat/services/pane/ChatPaneZoom';

import ChatPaneNotice from './ChatPaneNotice.vue';

defineProps<{ bytes: Uint8Array; loader?: InlinePdfDocumentLoader }>();
const emit = defineEmits<{ 'open-in-tab': [] }>();

const zoom = new ChatPaneZoom();
const zoomValue = ref(zoom.value);
const canZoomIn = ref(zoom.canZoomIn);
const canZoomOut = ref(zoom.canZoomOut);
const preview = ref<InstanceType<typeof InlinePdfPreview> | null>(null);
const pageNumber = ref(1);
const pageCount = ref(0);
const pageLabel = computed(() => pageCount.value > 0 ? `Page ${ pageNumber.value } of ${ pageCount.value }` : 'Page — of —');

function syncZoom(): void {
  zoomValue.value = zoom.value;
  canZoomIn.value = zoom.canZoomIn;
  canZoomOut.value = zoom.canZoomOut;
}
function zoomIn(): void { zoom.zoomIn(); syncZoom() }
function zoomOut(): void { zoom.zoomOut(); syncZoom() }
function onState(state: InlinePdfPreviewState): void {
  pageNumber.value = state.pageNumber;
  pageCount.value = state.pageCount;
}
function previous(): void { void preview.value?.previousPage() }
function next(): void { void preview.value?.nextPage() }
function onKeyDown(event: KeyboardEvent): void {
  if ((event.target as HTMLElement)?.closest('button')) return;
  if (preview.value?.handleKey(event.key)) event.preventDefault();
}
</script>

<style scoped>
.cpane-tools { display: flex; align-items: center; gap: 10px; padding: 9px 16px; border-bottom: 1px solid var(--border-default); background: var(--bg-surface); font-size: 13px; }
.cpane-space { flex: 1; }
.cpane-tool { display: inline-flex; align-items: center; justify-content: center; gap: 7px; padding: 7px; border: 0; border-radius: 8px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
.cpane-tool:hover { background: var(--bg-surface-hover); }
.cpane-tool:focus-visible { outline: 2px solid var(--accent-primary); }
.cpane-tool:disabled { opacity: .45; cursor: default; }
.cpane-tool:disabled:hover { background: transparent; }
.cpane-paperwell { min-height: 750px; padding: 28px; overflow: auto; background: var(--bg-surface-alt); }
/* Rendered at the 160% width and scaled down, so every zoom step stays crisp. */
.cpane-paper { width: 832px; max-width: none; margin: auto; border: 1px solid var(--border-default); background: var(--bg-page); }
.cpane-paper :deep(.pdf-preview) { background: var(--bg-page); }
.cpane-paper :deep(.pdf-page-frame) { padding: 0; }
.cpane-paper :deep(.pdf-page) { max-height: none; box-shadow: none; }
@container cpane (max-width: 600px) {
  .cpane-paperwell { padding: 10px; }
}
</style>

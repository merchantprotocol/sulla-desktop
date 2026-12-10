<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div ref="previewRoot" class="inline-html-preview">
    <div :class="['html-stage', 'view-' + view]">
      <webview
        v-if="shouldMountPreview && !renderError"
        :key="'inline-' + previewGeneration"
        :partition="partition"
        :src="previewUrl"
        :aria-label="'Preview of ' + name"
        webpreferences="nodeIntegration=no,contextIsolation=yes,sandbox=yes,webSecurity=yes,disableDialogs=yes,nodeIntegrationInSubFrames=no,nodeIntegrationInWorker=no"
        @did-attach="handleGuestAttached('inline', previewGeneration)"
        @dom-ready="handleGuestReady('inline', previewGeneration)"
        @did-finish-load="handleGuestReady('inline', previewGeneration)"
        @did-fail-load="handleDidFailLoad('inline', previewGeneration, $event)"
        @render-process-gone="handleRenderProcessGone"
        @unresponsive="handleUnresponsive"
      />
      <div v-else-if="!renderError" class="html-preview-placeholder" aria-hidden="true" />
    </div>
    <div v-if="renderError" class="preview-error" role="alert">
      <span>{{ renderError }}</span>
      <button type="button" @click="reloadPreview">Reload</button>
      <button type="button" @click="openInTab">Open in tab</button>
    </div>

    <dialog
      ref="dialog"
      class="html-lightbox"
      :aria-label="'Full-screen preview of ' + name"
      @close="restoreFocus"
      @cancel="handleCancel"
      @click.self="closeFullscreen"
    >
      <header class="lightbox-header">
        <strong>{{ name }}</strong>
        <span class="lightbox-spacer" />
        <button
          type="button"
          :aria-label="'Download ' + name"
          :disabled="downloadBusy"
          @click="emit('download')"
        >
          Download
        </button>
        <button type="button" @click="openInTab">Open in tab</button>
        <button type="button" aria-label="Close preview" @click="closeFullscreen">Close</button>
      </header>
      <p v-if="downloadError" class="lightbox-error" role="alert">{{ downloadError }}</p>
      <webview
        v-if="shouldMountFullscreen && !renderError"
        :key="'fullscreen-' + previewGeneration"
        :partition="partition"
        :src="previewUrl"
        :aria-label="'Full-screen preview of ' + name"
        webpreferences="nodeIntegration=no,contextIsolation=yes,sandbox=yes,webSecurity=yes,disableDialogs=yes,nodeIntegrationInSubFrames=no,nodeIntegrationInWorker=no"
        @did-attach="handleGuestAttached('fullscreen', previewGeneration)"
        @dom-ready="handleGuestReady('fullscreen', previewGeneration)"
        @did-finish-load="handleGuestReady('fullscreen', previewGeneration)"
        @did-fail-load="handleDidFailLoad('fullscreen', previewGeneration, $event)"
        @render-process-gone="handleRenderProcessGone"
        @unresponsive="handleUnresponsive"
      />
      <div v-if="fullscreenOpen && renderError" class="preview-error" role="alert">
        <span>{{ renderError }}</span>
        <button type="button" @click="reloadPreview">Reload</button>
        <button type="button" @click="openInTab">Open in tab</button>
      </div>
    </dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';

import { INLINE_HTML_PREVIEW_PARTITION } from '@pkg/shared/inlineHtmlPreview';
import {
  INLINE_HTML_PREVIEW_READINESS_TIMEOUT_MS,
  InlineHtmlPreviewDocument,
  InlineHtmlPreviewReadiness,
  type InlineFileActionReference,
} from './inlineFilePreview';
import { PreviewMountHysteresis } from './PreviewMountHysteresis';

const props = defineProps<{
  fileId:         string;
  downloadBusy?:  boolean;
  downloadError?: string;
  name: string;
  path: string;
  source: string;
  assetBaseUrl?: string;
  view: 'desktop' | 'phone';
}>();

const emit = defineEmits<{
  download:      [];
  'open-in-tab': [reference: InlineFileActionReference];
}>();

const previewDocument = new InlineHtmlPreviewDocument();
const previewUrl = computed(() => previewDocument.toDataUrl(props.source, props.assetBaseUrl));
const partition = INLINE_HTML_PREVIEW_PARTITION;
const tabActive = inject<Ref<boolean | undefined> | undefined>('chat:is-active', undefined);
const previewRoot = ref<HTMLElement | null>(null);
const dialog = ref<HTMLDialogElement | null>(null);
const fullscreenTrigger = ref<HTMLElement | null>(null);
const fullscreenOpen = ref(false);
const intersectsViewport = ref(false);
const documentVisible = ref(typeof document === 'undefined' || !document.hidden);
const canRunGuest = computed(() => tabActive?.value !== false && documentVisible.value);
const previewWanted = computed(() => intersectsViewport.value && canRunGuest.value);
const previewMounted = ref(false);
// Keep the guest alive briefly after it scrolls away or its tab hides, so a quick
// scroll or tab switch does not reload it and lose its interactive state.
const INLINE_PREVIEW_UNMOUNT_GRACE_MS = 30_000;
const previewMount = new PreviewMountHysteresis(INLINE_PREVIEW_UNMOUNT_GRACE_MS, {
  setTimeout:   (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimeout: handle => window.clearTimeout(handle as number),
}, mounted => { previewMounted.value = mounted });
watch(previewWanted, wanted => previewMount.update(wanted), { immediate: true });
const shouldMountPreview = computed(() => previewMounted.value);
const shouldMountFullscreen = computed(() => fullscreenOpen.value && canRunGuest.value);
const previewGeneration = ref(0);
const renderError = ref('');
let intersectionObserver: IntersectionObserver | undefined;
type PreviewGuestId = 'inline' | 'fullscreen';

const previewReadiness = new InlineHtmlPreviewReadiness(() => {
  if (!renderError.value) renderError.value = "This HTML preview couldn't load.";
}, INLINE_HTML_PREVIEW_READINESS_TIMEOUT_MS);

watch(() => ({
  inline: shouldMountPreview.value && !renderError.value,
  fullscreen: shouldMountFullscreen.value && !renderError.value,
  generation: previewGeneration.value,
}), ({ inline, fullscreen, generation }) => {
  if (inline) previewReadiness.mountGuest('inline', generation);
  else previewReadiness.unmountGuest('inline', generation);

  if (fullscreen) previewReadiness.mountGuest('fullscreen', generation);
  else previewReadiness.unmountGuest('fullscreen', generation);
}, { flush: 'post' });

onMounted(() => {
  document.addEventListener('visibilitychange', onDocumentVisibilityChange);
  const root = previewRoot.value;
  if (typeof IntersectionObserver === 'undefined' || !root) {
    // Electron supports IntersectionObserver; mounting immediately is a safe
    // compatibility fallback for test DOMs and older embedders.
    intersectsViewport.value = true;
    return;
  }
  intersectionObserver = new IntersectionObserver(entries => {
    intersectsViewport.value = entries.some(entry => entry.target === root && entry.isIntersecting);
  }, { rootMargin: '100px' });
  intersectionObserver.observe(root);
});

onBeforeUnmount(() => {
  intersectionObserver?.disconnect();
  document.removeEventListener('visibilitychange', onDocumentVisibilityChange);
  previewReadiness.dispose();
  previewMount.dispose();
});

function onDocumentVisibilityChange(): void {
  documentVisible.value = !document.hidden;
}

interface WebviewLoadFailureEvent extends Event {
  errorCode?: number;
  errorDescription?: string;
  isMainFrame?: boolean;
}

function isGuestActive(guestId: PreviewGuestId): boolean {
  return guestId === 'inline' ? shouldMountPreview.value : shouldMountFullscreen.value;
}

function handleGuestAttached(guestId: PreviewGuestId, generation: number): void {
  if (renderError.value || generation !== previewGeneration.value || !isGuestActive(guestId)) return;
  // The mount watcher starts the timer; did-attach is an idempotent fallback
  // for Electron versions that report guest attachment after the DOM update.
  previewReadiness.mountGuest(guestId, generation);
}

function handleGuestReady(guestId: PreviewGuestId, generation: number): void {
  if (renderError.value || generation !== previewGeneration.value || !isGuestActive(guestId)) return;
  previewReadiness.markReady(guestId, generation);
}

function handleDidFailLoad(guestId: PreviewGuestId, generation: number, event: Event): void {
  if (renderError.value || generation !== previewGeneration.value || !isGuestActive(guestId)) return;
  const failure = event as WebviewLoadFailureEvent;
  if (failure.errorCode === -3 || failure.isMainFrame !== true) return;

  const description = (failure.errorDescription ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/data:[^\s"'<>)]*/gi, '[HTML document]')
    .slice(0, 160);
  showPreviewError(description
    ? `This HTML preview couldn't load. ${description}`
    : "This HTML preview couldn't load.");
}

function showPreviewError(message: string): void {
  previewReadiness.stop();
  renderError.value = message;
}

function handleRenderProcessGone(): void {
  showPreviewError('The HTML preview stopped unexpectedly.');
}

function handleUnresponsive(): void {
  showPreviewError('The HTML preview is not responding.');
}

function reloadPreview(): void {
  const nextGeneration = previewGeneration.value + 1;
  previewReadiness.reset(nextGeneration);
  renderError.value = '';
  previewGeneration.value = nextGeneration;
}

function openFullscreen(trigger: HTMLElement): void {
  fullscreenTrigger.value = trigger;
  const element = dialog.value;
  if (!element) return;
  if (element.open) return;
  fullscreenOpen.value = true;
  if (typeof element.showModal === 'function') element.showModal();
  else element.setAttribute('open', '');
}

function closeFullscreen(): void {
  const element = dialog.value;
  if (!element) return;
  if (element.open && typeof element.close === 'function') element.close();
  else {
    element.removeAttribute('open');
    restoreFocus();
  }
}

function handleCancel(event: Event): void {
  // Keep restoration in the close event, after the native dialog has finished
  // closing. Otherwise Escape can focus the trigger while the modal is still
  // active, and the browser will move focus away again.
  event.preventDefault();
  closeFullscreen();
}

function restoreFocus(): void {
  const trigger = fullscreenTrigger.value;
  fullscreenTrigger.value = null;
  fullscreenOpen.value = false;
  if (trigger?.isConnected) trigger.focus({ preventScroll: true });
}

function openInTab(): void {
  emit('open-in-tab', { fileId: props.fileId, name: props.name, path: props.path });
  closeFullscreen();
}

defineExpose({ openFullscreen });
</script>

<style scoped>
.lightbox-error { margin: 0; padding: 8px 12px; color: var(--text-primary); font-size: 12px; }
.inline-html-preview { min-width: 0; }
.html-stage { display: flex; justify-content: center; min-height: 400px; background: var(--bg-surface-alt); }
.html-stage webview, .html-preview-placeholder { display: flex; width: 100%; height: 400px; border: 0; background: #fff; }
.html-preview-placeholder { flex: none; }
.preview-error { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-top: 1px solid var(--border-subtle); color: var(--status-error); font-size: 12px; }
.preview-error button { padding: 4px 9px; border: 1px solid var(--border-default); border-radius: 6px; background: var(--bg-surface); color: var(--text-primary); cursor: pointer; font: inherit; }
.preview-error button:focus-visible { outline: 2px solid var(--accent-primary); outline-offset: 2px; }
.html-stage.view-phone { min-height: 560px; padding: 16px 0; }
.html-stage.view-phone webview, .html-stage.view-phone .html-preview-placeholder { width: 375px; max-width: 100%; height: 560px; box-shadow: 0 0 0 1px var(--border-default); }
.html-lightbox:not([open]) { display: none; }
.html-lightbox { position: fixed; inset: 3vh 3vw; width: 94vw; max-width: none; height: 94vh; max-height: none; overflow: hidden; padding: 0; border: 1px solid var(--border-default); border-radius: 12px; background: var(--bg-surface); color: var(--text-primary); box-shadow: var(--elev-float); }
.html-lightbox::backdrop { background: var(--bg-overlay); }
.lightbox-header { display: flex; align-items: center; gap: 8px; height: 42px; padding: 0 10px 0 14px; border-bottom: 1px solid var(--border-subtle); }
.lightbox-header strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 550; }
.lightbox-spacer { flex: 1; }
.lightbox-header button { min-height: 28px; padding: 0 9px; border: 1px solid var(--border-default); border-radius: 7px; background: var(--bg-surface); color: var(--text-secondary); font: inherit; font-size: 12px; }
.lightbox-header button:focus-visible { outline: 2px solid var(--accent-primary); outline-offset: 2px; }
.html-lightbox webview { display: flex; width: 100%; height: calc(100% - 42px); border: 0; background: #fff; }
@media (max-width: 600px) { .html-lightbox { inset: 0; width: 100vw; height: 100vh; border-radius: 0; } }
</style>

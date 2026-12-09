<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div ref="host" class="inline-browser-view" />
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';

import { InlineBrowserChannels } from '@pkg/shared/inlineBrowser';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { InlineBrowserBoundsReporter } from './InlineBrowserBoundsReporter';

const props = defineProps<{ sessionId: string }>();
const tabActive = inject<Ref<boolean | undefined> | undefined>('chat:is-active', undefined);
const host = ref<HTMLElement | null>(null);
const documentVisible = ref(typeof document === 'undefined' || !document.hidden);
const intersectionVisible = ref(true);
const reporter = new InlineBrowserBoundsReporter(props.sessionId, request => ipcRenderer.send(InlineBrowserChannels.setBounds, request));
// ChatPage derives this injected flag from the selected Browser tab route, so it
// covers both a hidden chat tab and a route change without changing the route here.
const routeVisible = computed(() => tabActive?.value !== false);
let resizeObserver: ResizeObserver | undefined;
let intersectionObserver: IntersectionObserver | undefined;
let observedScroller: HTMLElement | null = null;
let observedTranscriptContent: HTMLElement | null = null;
let reportFrame: number | null = null;

function requestReport(): void {
  if (reportFrame !== null) return;
  reportFrame = requestAnimationFrame(() => {
    reportFrame = null;
    reportNow();
  });
}

function reportNow(): void {
  const element = host.value;

  if (!element) return;

  const scroller = element.closest<HTMLElement>('.scroller');
  if (scroller !== observedScroller) observeScroller(scroller);
  const hostRect = element.getBoundingClientRect();
  const clipRect = scroller?.getBoundingClientRect();
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const viewportHeight = document.documentElement.clientHeight || window.innerHeight;

  reporter.report({
    host: {
      left: hostRect.left,
      top: hostRect.top,
      right: hostRect.right,
      bottom: hostRect.bottom,
      width: hostRect.width,
      height: hostRect.height,
    },
    clip: clipRect
      ? { left: clipRect.left, top: clipRect.top, right: clipRect.right, bottom: clipRect.bottom, width: clipRect.width, height: clipRect.height }
      : { left: 0, top: 0, right: viewportWidth, bottom: viewportHeight, width: viewportWidth, height: viewportHeight },
    viewportWidth,
    viewportHeight,
    intersectionVisible: intersectionVisible.value,
    documentVisible: documentVisible.value,
    routeVisible: routeVisible.value,
    tabActive: tabActive?.value !== false,
  });
}

function observeScroller(scroller: HTMLElement | null): void {
  if (observedScroller) {
    observedScroller.removeEventListener('scroll', requestReport);
    resizeObserver?.unobserve(observedScroller);
  }
  if (observedTranscriptContent) resizeObserver?.unobserve(observedTranscriptContent);
  intersectionObserver?.disconnect();
  observedScroller = scroller;
  observedTranscriptContent = scroller?.querySelector<HTMLElement>('.chat-dialogue') ?? null;
  if (!scroller || !host.value) return;

  scroller.addEventListener('scroll', requestReport, { passive: true });
  resizeObserver?.observe(scroller);
  if (observedTranscriptContent) resizeObserver?.observe(observedTranscriptContent);
  intersectionObserver = new IntersectionObserver(entries => {
    intersectionVisible.value = entries.some(entry => entry.target === host.value && entry.intersectionRatio >= 1);
    requestReport();
  }, { root: scroller, threshold: [0, 1] });
  intersectionObserver.observe(host.value);
}

function onDocumentVisibilityChange(): void {
  documentVisible.value = !document.hidden;
  requestReport();
}

onMounted(() => {
  const element = host.value;
  if (!element) return;
  resizeObserver = new ResizeObserver(requestReport);
  resizeObserver.observe(element);
  observeScroller(element.closest<HTMLElement>('.scroller'));
  window.addEventListener('resize', requestReport, { passive: true });
  window.addEventListener('scroll', requestReport, { passive: true, capture: true });
  document.addEventListener('visibilitychange', onDocumentVisibilityChange);
  requestReport();
});

watch(() => tabActive?.value, requestReport, { flush: 'post' });
watch(routeVisible, requestReport, { flush: 'post' });

onBeforeUnmount(() => {
  if (reportFrame !== null) cancelAnimationFrame(reportFrame);
  if (observedScroller) observedScroller.removeEventListener('scroll', requestReport);
  resizeObserver?.disconnect();
  intersectionObserver?.disconnect();
  window.removeEventListener('resize', requestReport);
  window.removeEventListener('scroll', requestReport, true);
  document.removeEventListener('visibilitychange', onDocumentVisibilityChange);
  reporter.hide();
});
</script>

<style scoped>
.inline-browser-view {
  width: 100%;
  height: 100%;
  min-height: 1px;
  overflow: hidden;
}
</style>

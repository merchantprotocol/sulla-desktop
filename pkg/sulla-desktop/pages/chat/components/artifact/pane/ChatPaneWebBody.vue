<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="cpane-web">
    <form class="cpane-tools" @submit.prevent="go">
      <button class="cpane-tool" type="button" aria-label="Back" :disabled="!state.canGoBack" @click="back">←</button>
      <button class="cpane-tool" type="button" aria-label="Forward" :disabled="!state.canGoForward" @click="forward">→</button>
      <button class="cpane-tool" type="button" aria-label="Reload" @click="reload">↻</button>
      <input
        v-model="draft"
        class="cpane-address"
        type="text"
        inputmode="url"
        spellcheck="false"
        autocomplete="off"
        aria-label="Address"
        @focus="editing = true"
        @blur="editing = false"
        @keydown.esc="cancelEdit"
      >
    </form>
    <div class="cpane-web-stage">
      <webview
        v-if="mounted"
        ref="guest"
        :key="'web-' + generation"
        :partition="partition"
        :src="wrapperUrl"
        :aria-label="'Web page: ' + state.address"
        webpreferences="nodeIntegration=no,contextIsolation=yes,sandbox=yes,webSecurity=yes,disableDialogs=yes,disablePopups=yes,experimentalFeatures=no,plugins=no,enableBlinkFeatures=,navigateOnDragDrop=no,nodeIntegrationInSubFrames=no,nodeIntegrationInWorker=no"
        @did-frame-navigate="onFrameNavigate"
        @did-navigate-in-page="syncHistory"
        @did-fail-load="onFailLoad"
        @console-message="onConsole"
        @render-process-gone="session.guestGone()"
        @unresponsive="session.guestGone()"
      />
      <div v-if="state.status === 'loading'" class="cpane-web-loading" role="status">Loading page…</div>
      <ChatPaneNotice v-if="state.status === 'error'" class="cpane-web-error" tone="error" :message="state.error">
        <button type="button" @click="reload">Reload</button>
        <button type="button" @click="emit('open-in-tab')">Open in tab</button>
      </ChatPaneNotice>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

import { INLINE_HTML_PREVIEW_PARTITION } from '@pkg/shared/inlineHtmlPreview';
import type { ChatPaneBodyMeta } from '@pkg/pages/chat/services/pane/ChatPaneBodyMeta';
import type { ChatPaneServices } from '@pkg/pages/chat/services/pane/ChatPaneServices';
import { CHAT_PANE_WEB_FRAME_LOADED, type ChatPaneWebState } from '@pkg/pages/chat/services/pane/ChatPaneWebSession';

import ChatPaneNotice from './ChatPaneNotice.vue';

interface WebviewElement extends HTMLElement {
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
}

const props = defineProps<{ url: string; title?: string; services: ChatPaneServices }>();
const emit = defineEmits<{ meta: [meta: ChatPaneBodyMeta]; 'open-in-tab': [] }>();

// Same partition and preferences the inline HTML preview policy pins for every guest.
const partition = INLINE_HTML_PREVIEW_PARTITION;

const session = props.services.createWebSession(props.url);
const wrapperUrl = session.wrapperDataUrl();
const state = ref<ChatPaneWebState>(session.snapshot());
const draft = ref(state.value.address);
const editing = ref(false);
const guest = ref<WebviewElement | null>(null);
const mounted = ref(false);
const generation = ref(0);
const display = computed(() => props.services.address.display(state.value.address));
// The agent's title names the page it opened; after the user navigates elsewhere, name the host instead.
const pageName = computed(() => (props.title && state.value.address === session.initialUrl ? props.title : props.services.address.host(state.value.address)));

const stop = session.subscribe(next => {
  state.value = next;
  if (!editing.value) draft.value = next.address;
  emit('meta', { name: pageName.value, location: display.value, updatedAt: next.loadedAt, icon: 'browser', canOpenInTab: !!next.address, address: next.address });
});

/** Runs an address-bar/reload navigation for the user's own click or Enter (a real gesture, so history keeps the entry). */
function run(script: string | null): void {
  if (!script || !guest.value) return;
  void guest.value.executeJavaScript(script, true).catch(() => undefined);
}
function go(): void {
  editing.value = false;
  (document.activeElement as HTMLElement | null)?.blur?.();
  run(session.navigate(draft.value));
}
function reload(): void {
  if (state.value.status === 'error' && !guest.value) {
    generation.value++;
    return;
  }
  run(session.reload());
}
function cancelEdit(): void {
  draft.value = state.value.address;
  (document.activeElement as HTMLElement | null)?.blur?.();
}
function back(): void { guest.value?.goBack() }
function forward(): void { guest.value?.goForward() }
function syncHistory(): void {
  const view = guest.value;
  if (!view) return;
  try { session.historyChanged(view.canGoBack(), view.canGoForward()) } catch { /* guest not attached yet */ }
}
function onFrameNavigate(event: Event): void {
  const detail = event as Event & { url?: string; isMainFrame?: boolean };
  session.frameNavigated(String(detail.url ?? ''), detail.isMainFrame === true);
  syncHistory();
}
function onFailLoad(event: Event): void {
  const detail = event as Event & { errorCode?: number; validatedURL?: string; isMainFrame?: boolean };
  session.loadFailed(Number(detail.errorCode ?? 0), String(detail.validatedURL ?? ''), detail.isMainFrame === true);
}
function onConsole(event: Event): void {
  const detail = event as Event & { message?: string };
  if (detail.message !== CHAT_PANE_WEB_FRAME_LOADED) return;
  session.frameLoaded();
  syncHistory();
}

onMounted(() => {
  mounted.value = !!session.initialUrl;
  emit('meta', { name: pageName.value, location: display.value, updatedAt: null, icon: 'browser', canOpenInTab: !!state.value.address, address: state.value.address });
});
onBeforeUnmount(() => {
  stop();
  session.dispose();
});
</script>

<style scoped>
.cpane-web { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.cpane-tools { display: flex; align-items: center; gap: 10px; margin: 0; padding: 9px 16px; border-bottom: 1px solid var(--border-default); background: var(--bg-surface); font-size: 13px; }
.cpane-tool { display: inline-flex; align-items: center; justify-content: center; gap: 7px; padding: 7px; border: 0; border-radius: 8px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
.cpane-tool:hover { background: var(--bg-surface-hover); }
.cpane-tool:focus-visible { outline: 2px solid var(--accent-primary); }
.cpane-tool:disabled { cursor: default; }
.cpane-tool:disabled:hover { background: transparent; }
.cpane-address { flex: 1; min-width: 0; padding: 6px 12px; border: 1px solid var(--border-default); border-radius: 7px; background: var(--bg-page); color: inherit; font: inherit; text-overflow: ellipsis; white-space: nowrap; }
.cpane-address:focus-visible { outline: 2px solid var(--accent-primary); outline-offset: -1px; }
.cpane-web-stage { position: relative; display: flex; flex: 1; min-height: 0; background: var(--bg-page); }
.cpane-web-stage webview { display: flex; flex: 1; width: 100%; height: 100%; min-height: 0; border: 0; background: #fff; }
.cpane-web-loading { position: absolute; top: 12px; right: 16px; padding: 4px 10px; border-radius: 6px; background: var(--bg-surface); color: var(--text-secondary); font-size: 12px; }
.cpane-web-error { position: absolute; inset: 0; background: var(--bg-page); }
</style>

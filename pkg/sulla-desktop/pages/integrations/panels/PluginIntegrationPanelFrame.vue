<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div
    class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2"
    data-testid="plugin-integration-panel"
  >
    <p
      v-if="error"
      role="alert"
      class="p-4 text-sm text-[var(--status-error)]"
    >
      {{ error }}
    </p>
    <p
      v-else-if="!html"
      class="p-4 text-sm text-[var(--text-secondary)]"
    >
      Loading {{ title }}…
    </p>
    <!--
      The plugin document runs in a sandboxed iframe inside a dedicated, in-memory webview guest.
      The guest has no Node integration or preload; its isolated webview context cannot call app IPC
      or access the vault. The host drains only this guest's bounded bridge queue. The guest session
      and main-process guard deny navigation, popups and non-proxied WebRTC egress.
    -->
    <webview
      v-else
      ref="guest"
      :key="guestGeneration"
      :partition="partition"
      :src="guestUrl"
      :aria-label="title"
      webpreferences="nodeIntegration=no,contextIsolation=yes,sandbox=yes,webSecurity=yes,disableDialogs=yes,disablePopups=yes,experimentalFeatures=no,plugins=no,enableBlinkFeatures=,navigateOnDragDrop=no,nodeIntegrationInSubFrames=no,nodeIntegrationInWorker=no,allowRunningInsecureContent=no,webviewTag=no,devTools=no"
      class="w-full border-0"
      :style="{ height: `${height}px` }"
      @dom-ready="onGuestReady"
      @did-finish-load="onGuestReady"
      @did-start-navigation="onGuestNavigationStarted"
      @did-fail-load="onGuestLoadFailed"
      @render-process-gone="onGuestStopped"
      @unresponsive="onGuestUnresponsive"
      @destroyed="onGuestDestroyed"
      @console-message="onGuestConsoleMessage"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { PluginIntegrationPanelBridge } from './PluginIntegrationPanelBridge';
import { PluginIntegrationPanelGuestDocument, PluginIntegrationPanelGuestTransport, type PluginIntegrationPanelWebview } from './PluginIntegrationPanelGuestDocument';

import { INTEGRATION_PANEL_GUEST_PARTITION } from '@pkg/shared/integrationPanelGuest';
import { useTheme } from '@pkg/composables/useTheme';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const props = defineProps<{ extensionId: string; panelId: string; title: string; integrationId: string }>();

const { isDark } = useTheme();
const guest = ref<PluginIntegrationPanelWebview | null>(null);
const html = ref('');
const error = ref('');
const height = ref(480);
const guestGeneration = ref(0);
const partition = INTEGRATION_PANEL_GUEST_PARTITION;
const guestDocument = new PluginIntegrationPanelGuestDocument();
const guestUrl = computed(() => guestDocument.toDataUrl(html.value));
let transport: PluginIntegrationPanelGuestTransport | null = null;
let bridge: PluginIntegrationPanelBridge | null = null;
let loadGeneration = 0;
let guestReady = false;
let guestInitialized = false;
let polling = false;
let pollGeneration = 0;
let resumeAfterNavigationCancel = false;
let pollHandle: number | undefined;

interface GuestLoadFailureEvent extends Event {
  errorCode?: number;
  errorDescription?: string;
  isMainFrame?: boolean;
}

interface GuestNavigationEvent extends Event {
  url?:         string;
  isMainFrame?: boolean;
  isInPlace?:   boolean;
}

interface GuestConsoleMessageEvent extends Event {
  message?: string;
}

async function load(): Promise<void> {
  const generation = ++loadGeneration;
  const panelRef = { extensionId: props.extensionId, integrationId: props.integrationId, panelId: props.panelId };
  const panelTransport = new PluginIntegrationPanelGuestTransport(() => generation === loadGeneration && guestReady ? guest.value : null);
  transport = panelTransport;
  bridge = new PluginIntegrationPanelBridge({
    ref:         () => panelRef,
    frameWindow: () => panelTransport,
    ipc:         ipcRenderer as any,
    onResize:    (next) => { if (generation === loadGeneration) height.value = next },
  });
  stopBridgePolling();
  resumeAfterNavigationCancel = false;
  guestReady = false;
  guestInitialized = false;
  html.value = '';
  error.value = '';
  try {
    const result = await (ipcRenderer as any).invoke('extensions-ui:panel-document', { extensionId: props.extensionId, panelId: props.panelId });
    if (generation !== loadGeneration) return;
    if (result?.ok) {
      html.value = result.html;
      guestGeneration.value++;
    } else {
      error.value = result?.error || 'This panel could not be loaded.';
    }
  } catch {
    error.value = 'This panel could not be loaded.';
  }
}

function sendTheme(): void {
  if (!guestReady || !transport) return;
  transport.postMessage({ type: 'sulla-integration-panel:init', integrationId: props.integrationId, isDark: isDark.value }, '*');
}

async function pollBridge(): Promise<void> {
  const generation = loadGeneration;
  const poll = pollGeneration;
  const panelTransport = transport;
  const panelBridge = bridge;
  if (!guestReady || polling || !panelTransport || !panelBridge) return;
  polling = true;
  try {
    const messages = await panelTransport.drain();
    if (generation !== loadGeneration || poll !== pollGeneration || !guestReady) return;
    for (const data of messages) {
      if (generation !== loadGeneration || poll !== pollGeneration || !guestReady) return;
      await panelBridge.handle({ source: panelTransport, data });
    }
  } finally {
    if (generation === loadGeneration && poll === pollGeneration) polling = false;
  }
}

function startBridgePolling(): void {
  if (pollHandle !== undefined) return;
  pollHandle = window.setInterval(() => { void pollBridge() }, 100);
}

function stopBridgePolling(): void {
  pollGeneration++;
  if (pollHandle !== undefined) window.clearInterval(pollHandle);
  pollHandle = undefined;
  polling = false;
}

function onGuestReady(): void {
  if (!html.value || error.value) return;
  resumeAfterNavigationCancel = false;
  guestReady = true;
  if (!guestInitialized) {
    guestInitialized = true;
    sendTheme();
  }
  startBridgePolling();
}

function onGuestNavigationStarted(event: Event): void {
  const navigation = event as GuestNavigationEvent;
  if (navigation.isMainFrame !== true || navigation.isInPlace === true || !guestReady) return;
  resumeAfterNavigationCancel = true;
  stopBridgePolling();
  guestReady = false;
  guestInitialized = false;
}

function onGuestLoadFailed(event: Event): void {
  const failure = event as GuestLoadFailureEvent;
  if (failure.isMainFrame === false) return;
  if (failure.errorCode === -3) {
    if (resumeAfterNavigationCancel) onGuestReady();
    return;
  }
  stopBridgePolling();
  resumeAfterNavigationCancel = false;
  guestReady = false;
  guestInitialized = false;
  error.value = 'This panel could not be loaded.';
}

function onGuestStopped(): void {
  stopBridgePolling();
  resumeAfterNavigationCancel = false;
  guestReady = false;
  guestInitialized = false;
  error.value = 'This panel stopped unexpectedly.';
}

function onGuestUnresponsive(): void {
  stopBridgePolling();
  resumeAfterNavigationCancel = false;
  guestReady = false;
  guestInitialized = false;
  error.value = 'This panel is not responding.';
}

function onGuestDestroyed(): void {
  stopBridgePolling();
  resumeAfterNavigationCancel = false;
  guestReady = false;
  guestInitialized = false;
}

function onGuestConsoleMessage(event: Event): void {
  const message = (event as GuestConsoleMessageEvent).message;
  if (typeof message === 'string' && message.startsWith('[IntegrationPanelGuest]')) console.warn(message);
}

watch(() => [props.extensionId, props.panelId, props.integrationId], () => { void load() });
watch(isDark, sendTheme);
onMounted(() => { void load() });
onBeforeUnmount(() => {
  loadGeneration++;
  stopBridgePolling();
});
</script>

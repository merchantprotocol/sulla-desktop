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
      The guest has no Node integration, preload, IPC or vault access, and web security is enabled.
      Its own session and main-process guard deny permissions, network requests, navigation, popups
      and non-proxied WebRTC egress. The guest shell relays only resize and this panel's settings.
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
      @did-fail-load="onGuestLoadFailed"
      @render-process-gone="onGuestStopped"
      @unresponsive="onGuestUnresponsive"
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
let pollHandle: number | undefined;

interface GuestLoadFailureEvent extends Event {
  errorCode?: number;
  errorDescription?: string;
  isMainFrame?: boolean;
}

async function load(): Promise<void> {
  const generation = ++loadGeneration;
  const panelRef = { extensionId: props.extensionId, integrationId: props.integrationId, panelId: props.panelId };
  const panelTransport = new PluginIntegrationPanelGuestTransport(() => generation === loadGeneration ? guest.value : null);
  transport = panelTransport;
  bridge = new PluginIntegrationPanelBridge({
    ref:         () => panelRef,
    frameWindow: () => panelTransport,
    ipc:         ipcRenderer as any,
    onResize:    (next) => { if (generation === loadGeneration) height.value = next },
  });
  stopBridgePolling();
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
  const panelTransport = transport;
  const panelBridge = bridge;
  if (!guestReady || polling || !panelTransport || !panelBridge) return;
  polling = true;
  try {
    const messages = await panelTransport.drain();
    if (generation !== loadGeneration) return;
    for (const data of messages) {
      if (generation !== loadGeneration) return;
      await panelBridge.handle({ source: panelTransport, data });
    }
  } finally {
    if (generation === loadGeneration) polling = false;
  }
}

function startBridgePolling(): void {
  if (pollHandle !== undefined) return;
  pollHandle = window.setInterval(() => { void pollBridge() }, 100);
}

function stopBridgePolling(): void {
  if (pollHandle !== undefined) window.clearInterval(pollHandle);
  pollHandle = undefined;
  polling = false;
}

function onGuestReady(): void {
  if (!html.value || error.value) return;
  guestReady = true;
  if (!guestInitialized) {
    guestInitialized = true;
    sendTheme();
  }
  startBridgePolling();
}

function onGuestLoadFailed(event: Event): void {
  const failure = event as GuestLoadFailureEvent;
  if (failure.errorCode === -3 || failure.isMainFrame === false) return;
  stopBridgePolling();
  guestReady = false;
  guestInitialized = false;
  error.value = 'This panel could not be loaded.';
}

function onGuestStopped(): void {
  stopBridgePolling();
  guestReady = false;
  guestInitialized = false;
  error.value = 'This panel stopped unexpectedly.';
}

function onGuestUnresponsive(): void {
  stopBridgePolling();
  guestReady = false;
  guestInitialized = false;
  error.value = 'This panel is not responding.';
}

watch(() => [props.extensionId, props.panelId, props.integrationId], () => { void load() });
watch(isDark, sendTheme);
onMounted(() => { void load() });
onBeforeUnmount(() => {
  loadGeneration++;
  stopBridgePolling();
});
</script>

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
      Isolation: opaque origin (no allow-same-origin), network subresources blocked by CSP, and
      WebRTC egress reduced by host policy, not blocked; full WebRTC isolation is a follow-up. No
      camera/microphone/geolocation/display-capture permissions, no IPC, no vault. The panel
      can only resize itself and read/write its own namespaced settings through PluginIntegrationPanelBridge.
    -->
    <iframe
      v-else
      ref="frame"
      :name="INTEGRATION_PANEL_FRAME_NAME"
      :title="title"
      sandbox="allow-scripts"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'"
      referrerpolicy="no-referrer"
      :srcdoc="html"
      class="w-full border-0"
      :style="{ height: `${height}px` }"
      @load="sendTheme"
    />
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { PluginIntegrationPanelBridge } from './PluginIntegrationPanelBridge';

import { INTEGRATION_PANEL_FRAME_NAME } from '@pkg/agent/extensions/IntegrationPanelFrameContract';
import { useTheme } from '@pkg/composables/useTheme';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const props = defineProps<{ extensionId: string; panelId: string; title: string; integrationId: string }>();

const { isDark } = useTheme();
const frame = ref<HTMLIFrameElement | null>(null);
const html = ref('');
const error = ref('');
const height = ref(480);

function sendTheme() {
  frame.value?.contentWindow?.postMessage({ type: 'sulla-integration-panel:init', integrationId: props.integrationId, isDark: isDark.value }, '*');
}

const bridge = new PluginIntegrationPanelBridge({
  ref:         () => ({ extensionId: props.extensionId, integrationId: props.integrationId, panelId: props.panelId }),
  frameWindow: () => frame.value?.contentWindow,
  ipc:         ipcRenderer as any,
  onResize:    (next) => { height.value = next },
});

function onMessage(event: MessageEvent) {
  void bridge.handle(event);
}

async function load() {
  html.value = '';
  error.value = '';
  try {
    const result = await (ipcRenderer as any).invoke('extensions-ui:panel-document', { extensionId: props.extensionId, panelId: props.panelId });
    if (result?.ok) html.value = result.html;
    else error.value = result?.error || 'This panel could not be loaded.';
  } catch {
    error.value = 'This panel could not be loaded.';
  }
}

watch(() => [props.extensionId, props.panelId], () => void load());
watch(isDark, sendTheme);
onMounted(() => {
  window.addEventListener('message', onMessage);
  void load();
});
onBeforeUnmount(() => window.removeEventListener('message', onMessage));
</script>

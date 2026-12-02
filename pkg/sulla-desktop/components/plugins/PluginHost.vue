<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  PluginHost mounts one plugin page in its own sandboxed guest. It sets only the
  partition and the sulla-plugin:// URL: main pins every webPreference and the
  preload in will-attach-webview, and serves files only from that plugin's own
  installed directory. Plugin identity and thread come from main's binding, never
  from the plugin.
-->
<template>
  <div class="plugin-host" :data-plugin-id="pluginId">
    <webview
      v-if="session.state.value !== 'disabled'"
      ref="guest"
      :key="session.generation.value"
      class="plugin-host-guest"
      :class="{ 'plugin-host-guest-hidden': session.state.value !== 'ok' }"
      :partition="partition"
      :src="src"
      :aria-label="title"
      @did-attach="onGuestReady"
      @dom-ready="onGuestReady"
      @render-process-gone="session.guestCrashed()"
      @unresponsive="session.guestUnresponsive()"
      @responsive="session.guestResponsive()"
    />
    <div v-if="session.state.value === 'loading'" class="plugin-host-status" role="status">
      Loading {{ title }}…
    </div>
    <div v-else-if="session.state.value !== 'ok'" class="plugin-host-status" role="alert">
      <p>{{ message }}</p>
      <button
        v-if="session.state.value !== 'disabled'"
        type="button"
        class="plugin-host-reload"
        @click="session.reload()"
      >
        Reload
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

import { PluginViewSession, type PluginViewIpc } from './PluginViewSession';

import type { PluginSlot } from '@pkg/shared/plugins/PluginManifest';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const props = defineProps<{
  pluginId: string;
  viewSlot: PluginSlot;
  /** Entry page inside the plugin package, e.g. `panel.html`. */
  entry:    string;
  title:    string;
  /** The chat's backend thread id; '' for views outside a chat. */
  threadId?: string;
}>();
const emit = defineEmits<{ disabled: [] }>();

interface GuestElement extends HTMLElement { getWebContentsId(): number }
const guest = ref<GuestElement | null>(null);
const partition = computed(() => `persist:sulla-plugin-${ props.pluginId }`);
const src = computed(() => `sulla-plugin://${ props.pluginId }/${ props.entry.split('/').map(encodeURIComponent).join('/') }`);
const session = new PluginViewSession(
  ipcRenderer as unknown as PluginViewIpc,
  () => ({ pluginId: props.pluginId, slot: props.viewSlot, threadId: props.threadId ?? '' }),
  () => crypto.randomUUID(),
  () => emit('disabled'),
);
const message = computed(() => {
  switch (session.state.value) {
    case 'errored': return 'This plugin hit an error.';
    case 'unresponsive': return 'This plugin stopped responding.';
    case 'disabled': return 'This plugin is turned off.';
    default: return 'This plugin crashed.';
  }
});

function onGuestReady(): void {
  let id = 0;
  try {
    id = guest.value?.getWebContentsId() ?? 0;
  } catch {
    return; // Not attached yet; dom-ready follows.
  }
  void session.bind(id);
}

onMounted(() => session.start());
onBeforeUnmount(() => session.stop());
</script>

<style scoped>
.plugin-host { position: relative; display: flex; flex-direction: column; width: 100%; height: 100%; min-height: 0; background: var(--bg-surface); }
.plugin-host-guest { flex: 1 1 auto; width: 100%; height: 100%; min-height: 0; border: 0; }
.plugin-host-guest-hidden { visibility: hidden; }
.plugin-host-status {
  position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px;
  padding: 24px; text-align: center; color: var(--text-secondary); font: 13px/1.5 var(--font-body); background: var(--bg-surface);
}
.plugin-host-status p { margin: 0; color: var(--text-primary); }
.plugin-host-reload {
  padding: 6px 12px; border: 1px solid var(--border-default); border-radius: 7px; background: var(--bg-surface);
  color: var(--text-primary); font: inherit; font-size: 12px; cursor: pointer;
}
.plugin-host-reload:hover { border-color: var(--accent); }
.plugin-host-reload:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
</style>

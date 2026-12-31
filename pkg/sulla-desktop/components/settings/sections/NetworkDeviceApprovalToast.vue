<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowReactive } from 'vue';

import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { NetworkDevicesController } from './NetworkDevicesController';
import type { NetworkDevicesIpc } from './NetworkDevicesController';

const controller = shallowReactive(new NetworkDevicesController({
  ipc: ipcRenderer as unknown as NetworkDevicesIpc,
  confirmAction: message => window.confirm(message),
}));
const approvalPrompt = computed(() => controller.approvalPrompt);

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') controller.dismissApprovalPrompt();
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
  void controller.mount();
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown);
  controller.dispose();
});
</script>

<template>
  <Transition name="network-toast">
    <aside v-if="approvalPrompt" class="network-approval-toast" role="status" aria-live="polite" aria-label="New device approval">
      <div class="network-toast-heading">
        <span class="network-toast-icon" aria-hidden="true">
          <svg viewBox="0 0 16 16"><path d="M5 1.5h6v13H5zM7.5 12.25h1" /></svg>
        </span>
        <div class="network-toast-copy">
          <b>New device wants to join</b>
          <span>{{ controller.approvalPromptSubtitle }}</span>
        </div>
      </div>
      <p v-if="controller.errorMessage" class="network-toast-error" role="alert">{{ controller.errorMessage }}</p>
      <div class="network-toast-actions">
        <button type="button" class="network-toast-button" :disabled="Boolean(controller.busyDeviceId)" @click="controller.denyDevice(approvalPrompt.deviceId)">Deny</button>
        <button type="button" class="network-toast-button primary" :disabled="Boolean(controller.busyDeviceId)" @click="controller.approveDevice(approvalPrompt.deviceId)">Approve</button>
      </div>
    </aside>
  </Transition>
</template>

<style scoped>
.network-approval-toast { position: fixed; z-index: 10000; top: 56px; right: 22px; width: min(390px, calc(100vw - 36px)); padding: 14px; border: 1px solid var(--border-strong); border-radius: 12px; background: var(--bg-surface); color: var(--text-primary); box-shadow: 0 12px 32px rgba(0, 0, 0, .22); }
.network-toast-heading { display: flex; align-items: flex-start; gap: 11px; }
.network-toast-icon { display: grid; place-items: center; width: 30px; height: 30px; flex: none; border-radius: 8px; background: var(--bg-surface-alt); }
.network-toast-icon svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.3; }
.network-toast-copy { display: grid; gap: 3px; min-width: 0; font-size: 12.5px; line-height: 1.4; }
.network-toast-copy b { font-size: 13px; font-weight: 600; }
.network-toast-copy span { color: var(--text-secondary); overflow-wrap: anywhere; }
.network-toast-actions { display: flex; justify-content: flex-end; gap: 7px; margin-top: 12px; }
.network-toast-button { min-width: 68px; height: 30px; padding: 0 11px; border: 1px solid var(--border-strong); border-radius: 7px; background: transparent; color: var(--text-primary); font: 500 12px var(--font-body); cursor: pointer; }
.network-toast-button.primary { border-color: var(--accent); background: var(--accent); color: #fff; }
.network-toast-button:disabled { opacity: .5; cursor: not-allowed; }
.network-toast-error { margin: 9px 0 0; color: var(--text-error); font-size: 11.5px; line-height: 1.4; }
.network-toast-enter-active, .network-toast-leave-active { transition: opacity .16s ease, transform .16s ease; }
.network-toast-enter-from, .network-toast-leave-to { opacity: 0; transform: translateY(-6px); }
</style>

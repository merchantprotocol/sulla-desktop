<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import {
  MacLinkPeersClient,
  type MacLinkKeyMismatch,
  type MacLinkPendingPeer,
} from '@pkg/pages/chat/services/MacLinkPeersClient';

const client = new MacLinkPeersClient(ipcRenderer as unknown as ConstructorParameters<typeof MacLinkPeersClient>[0]);
const pendingPeers = ref<MacLinkPendingPeer[]>([]);
const ownFingerprint = ref<string | null>(null);
const mismatches = ref<MacLinkKeyMismatch[]>([]);
const busyDeviceId = ref('');
const errorText = ref('');
const activePending = computed(() => pendingPeers.value[0] ?? null);
const unsubscribers: (() => void)[] = [];

function removePending(deviceId: string): void {
  pendingPeers.value = pendingPeers.value.filter(peer => peer.deviceId !== deviceId);
}

function addPending(peer: MacLinkPendingPeer): void {
  if (mismatches.value.some(mismatch => mismatch.deviceId === peer.deviceId)) return;
  if (!pendingPeers.value.some(current => current.deviceId === peer.deviceId)) pendingPeers.value = [...pendingPeers.value, peer];
}

async function refresh(): Promise<void> {
  try {
    const [nextPending, nextFingerprint] = await Promise.all([client.pendingPeers(), client.ownFingerprint()]);
    pendingPeers.value = nextPending.filter(peer => !mismatches.value.some(mismatch => mismatch.deviceId === peer.deviceId));
    ownFingerprint.value = nextFingerprint;
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error);
  }
}

async function accept(peer: MacLinkPendingPeer): Promise<void> {
  if (!ownFingerprint.value || mismatches.value.some(mismatch => mismatch.deviceId === peer.deviceId)) return;
  busyDeviceId.value = peer.deviceId;
  errorText.value = '';
  try {
    const result = await client.acceptPending(peer.deviceId);
    if (!result.ok) {
      errorText.value = result.reason === 'key-mismatch'
        ? 'This device presented a different key. Accept is disabled until you verify the device identity.'
        : 'This request is no longer pending. Refresh the device list.';
      return;
    }
    removePending(peer.deviceId);
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error);
  } finally {
    busyDeviceId.value = '';
  }
}

async function reject(peer: MacLinkPendingPeer): Promise<void> {
  busyDeviceId.value = peer.deviceId;
  errorText.value = '';
  try {
    const result = await client.rejectPending(peer.deviceId);
    if (!result.ok) {
      errorText.value = 'This request is no longer pending. Refresh the device list.';
      return;
    }
    removePending(peer.deviceId);
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error);
  } finally {
    busyDeviceId.value = '';
  }
}

onMounted(() => {
  unsubscribers.push(client.subscribePending(addPending));
  unsubscribers.push(client.subscribeKeyMismatch(event => {
    removePending(event.deviceId);
    if (!mismatches.value.some(current => current.deviceId === event.deviceId)) mismatches.value = [...mismatches.value, event];
  }));
  unsubscribers.push(client.subscribeAccessStatus(event => {
    if (event.state !== 'pending') removePending(event.deviceId);
  }));
  void refresh();
});

onBeforeUnmount(() => unsubscribers.splice(0).forEach(unsubscribe => unsubscribe()));
</script>

<template>
  <section v-if="activePending" class="mac-access-prompt" role="alertdialog" aria-labelledby="mac-access-title" aria-describedby="mac-access-description">
    <div class="mac-access-main">
      <span class="mac-access-icon" aria-hidden="true">⌘</span>
      <div class="mac-access-copy">
        <strong id="mac-access-title">{{ activePending.displayName }} wants to use this device</strong>
        <span id="mac-access-description">Accepting lets this device chat with and run sub-agents here. This device will not be able to use theirs.</span>
      </div>
    </div>
    <div class="mac-access-fingerprints">
      <div><small>Requester's fingerprint</small><code>{{ activePending.keyFingerprint }}</code></div>
      <div><small>This device's fingerprint</small><code>{{ ownFingerprint || 'Unavailable' }}</code></div>
    </div>
    <p v-if="!ownFingerprint" class="mac-access-error" role="alert">This device's fingerprint could not be read, so accepting is disabled.</p>
    <p v-if="errorText" class="mac-access-error" role="alert">{{ errorText }}</p>
    <div class="mac-access-actions">
      <button type="button" :disabled="busyDeviceId === activePending.deviceId" @click="reject(activePending)">Reject</button>
      <button type="button" class="primary" :disabled="busyDeviceId === activePending.deviceId || !ownFingerprint" @click="accept(activePending)">{{ busyDeviceId === activePending.deviceId ? 'Saving…' : 'Accept' }}</button>
    </div>
  </section>

  <section v-if="mismatches.length" class="mac-access-mismatch" role="alert">
    <strong>Device key mismatch — request refused</strong>
    <p v-for="mismatch in mismatches" :key="mismatch.deviceId">{{ mismatch.displayName }} presented {{ mismatch.presentedFingerprint }}<template v-if="mismatch.expectedFingerprint">; expected {{ mismatch.expectedFingerprint }}</template>. Do not accept this device.</p>
  </section>
</template>

<style scoped>
.mac-access-prompt, .mac-access-mismatch { display: grid; gap: 12px; width: 100%; padding: 14px; border: 1px solid var(--border-default); border-radius: 10px; background: var(--bg-page); color: var(--text-primary); box-shadow: var(--shadow-md); }
.mac-access-mismatch { position: fixed; top: 52px; right: 20px; z-index: 10001; width: min(390px, calc(100vw - 40px)); border-color: var(--status-error); }
.mac-access-main { display: flex; align-items: flex-start; gap: 10px; }
.mac-access-icon { display: grid; width: 28px; height: 28px; flex: none; place-items: center; border-radius: 8px; background: var(--bg-surface-alt); color: var(--accent); font-size: 15px; }
.mac-access-copy { display: grid; gap: 3px; min-width: 0; }
.mac-access-copy strong, .mac-access-mismatch strong { font-size: 13px; line-height: 1.35; }
.mac-access-copy span, .mac-access-mismatch p { margin: 0; color: var(--text-secondary); font-size: 12px; line-height: 1.45; }
.mac-access-fingerprints { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.mac-access-fingerprints div { display: grid; gap: 4px; padding: 8px; border-radius: 7px; background: var(--bg-surface); }
.mac-access-fingerprints small { color: var(--text-secondary); font-size: 10px; }
.mac-access-fingerprints code { font: 600 16px var(--font-mono); letter-spacing: .06em; }
.mac-access-error { margin: 0; color: var(--text-error); font-size: 12px; }
.mac-access-actions { display: flex; justify-content: flex-end; gap: 6px; }
.mac-access-actions button { min-height: 30px; padding: 0 10px; border: 1px solid var(--border-strong); border-radius: 7px; background: var(--bg-page); color: var(--text-primary); font: 500 12px var(--font-body); cursor: pointer; }
.mac-access-actions button.primary { border-color: var(--accent); background: var(--accent); color: var(--text-on-accent); }
.mac-access-actions button:disabled { opacity: .5; cursor: not-allowed; }
.mac-access-mismatch { display: grid; gap: 5px; }
@media (max-width: 600px) { .mac-access-fingerprints { grid-template-columns: 1fr; } }
</style>

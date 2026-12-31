<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';

import PrefCard from '../PrefCard.vue';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { MacLinkNetworkTrustClient } from '@pkg/pages/chat/services/MacLinkNetworkTrustClient';
import type { NetworkTrustDecision, NetworkTrustNetwork } from '@pkg/shared/macLinkNetworkTrust';

const client = new MacLinkNetworkTrustClient(ipcRenderer as unknown as ConstructorParameters<typeof MacLinkNetworkTrustClient>[0]);
const networks = ref<NetworkTrustNetwork[]>([]);
const busyKey = ref('');
const errorText = ref('');
const notice = ref('');
const trustedCount = computed(() => networks.value.filter(network => network.decision === 'trusted').length);

function networkLabel(network: NetworkTrustNetwork): string {
  return network.displayName?.trim() || network.subnet || 'Unknown network';
}

function decisionLabel(decision: NetworkTrustDecision): string {
  if (decision === 'trusted') return 'Trusted';
  if (decision === 'public') return 'Public';
  return 'Not decided';
}

async function refresh(): Promise<void> {
  errorText.value = '';
  try {
    networks.value = await client.networks();
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error);
  }
}

async function setDecision(network: NetworkTrustNetwork, decision: 'trusted' | 'public'): Promise<void> {
  busyKey.value = network.key;
  errorText.value = '';
  notice.value = '';
  try {
    const result = await client.setDecision(network.key, decision);
    if (!result.ok) throw new Error('This network changed before the decision could be saved. Refresh and try again.');
    notice.value = `${ networkLabel(network) } is now ${ decisionLabel(decision).toLowerCase() }.`;
    await refresh();
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error);
  } finally {
    busyKey.value = '';
  }
}

async function forget(network: NetworkTrustNetwork): Promise<void> {
  busyKey.value = network.key;
  errorText.value = '';
  notice.value = '';
  try {
    const result = await client.forget(network.key);
    if (!result.ok) throw new Error('This network could not be forgotten. Refresh and try again.');
    notice.value = `${ networkLabel(network) } was forgotten.`;
    await refresh();
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error);
  } finally {
    busyKey.value = '';
  }
}

onMounted(() => { void refresh(); });
</script>

<template>
  <PrefCard title="Networks">
    <div class="mac-network-trust">
      <p class="mac-network-intro">Your devices can find each other only on trusted networks. Public and undecided networks stay closed to local links.</p>
      <p v-if="networks.length" class="mac-network-count">{{ trustedCount }} trusted</p>
      <p v-if="!networks.length && !errorText" class="mac-network-muted">No network decisions saved yet.</p>
      <div role="list">
        <div v-for="network in networks" :key="network.key" class="mac-network-row" role="listitem">
          <div class="mac-network-copy">
            <strong :title="networkLabel(network)">{{ networkLabel(network) }}</strong>
            <small>{{ decisionLabel(network.decision) }}</small>
          </div>
          <span class="mac-network-pill" :class="network.decision">{{ decisionLabel(network.decision) }}</span>
          <div class="mac-network-actions" role="group" :aria-label="`Trust settings for ${ networkLabel(network) }`">
            <button type="button" class="mac-network-button" :aria-pressed="network.decision === 'trusted'" :disabled="busyKey === network.key" @click="setDecision(network, 'trusted')">Trusted</button>
            <button type="button" class="mac-network-button" :aria-pressed="network.decision === 'public'" :disabled="busyKey === network.key" @click="setDecision(network, 'public')">Public</button>
            <button type="button" class="mac-network-button danger" :disabled="busyKey === network.key" @click="forget(network)">Forget</button>
          </div>
        </div>
      </div>
      <p v-if="errorText" class="mac-network-message error" role="alert">{{ errorText }}</p>
      <p v-if="notice" class="mac-network-message success" role="status">{{ notice }}</p>
    </div>
  </PrefCard>
</template>

<style scoped>
.mac-network-trust { display: grid; gap: 9px; padding: 14px 18px; color: var(--text-primary); }
.mac-network-intro, .mac-network-muted { margin: 0; color: var(--text-secondary); font-size: 12px; line-height: 1.45; }
.mac-network-count { justify-self: end; margin: 0; padding: 3px 9px; border-radius: 999px; background: var(--bg-surface-alt); color: var(--text-secondary); font-size: 11px; font-weight: 600; }
.mac-network-row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; gap: 10px; padding: 8px 0; border-top: 1px solid var(--border-default); }
.mac-network-copy { display: grid; gap: 2px; min-width: 0; }
.mac-network-copy strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; }
.mac-network-copy small { color: var(--text-secondary); font-size: 11px; }
.mac-network-pill { padding: 3px 9px; border-radius: 999px; background: var(--bg-warning); color: var(--text-warning); font-size: 11px; font-weight: 600; }
.mac-network-pill.trusted { background: var(--bg-success); color: var(--text-success); }
.mac-network-pill.public { background: var(--bg-surface-alt); color: var(--text-secondary); }
.mac-network-actions { display: flex; flex-wrap: wrap; gap: 5px; }
.mac-network-button { min-height: 28px; padding: 0 9px; border: 1px solid var(--border-strong); border-radius: 7px; background: var(--bg-page); color: var(--text-primary); font: 500 11px var(--font-body); cursor: pointer; }
.mac-network-button[aria-pressed='true'] { border-color: var(--accent); background: var(--bg-surface); }
.mac-network-button:disabled { opacity: .45; cursor: not-allowed; }
.mac-network-button.danger { color: var(--text-error); }
.mac-network-message { margin: 0; padding: 8px 10px; border-radius: 8px; font-size: 12px; }
.mac-network-message.error { background: var(--bg-error); color: var(--text-error); }
.mac-network-message.success { background: var(--bg-success); color: var(--text-success); }
@media (max-width: 760px) { .mac-network-row { grid-template-columns: minmax(0, 1fr) auto; } .mac-network-actions { grid-column: 1 / -1; } }
</style>

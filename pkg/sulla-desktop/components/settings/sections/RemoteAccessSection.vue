<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowReactive, ref } from 'vue';

import PrefCard from '../PrefCard.vue';
import PrefRow from '../PrefRow.vue';
import PrefToggle from '../PrefToggle.vue';
import BuiltInTailscaleCard from './BuiltInTailscaleCard.vue';
import MacLinkPairingPanel from './MacLinkPairingPanel.vue';
import MacLinkNetworkTrustPanel from './MacLinkNetworkTrustPanel.vue';
import { NetworkDevicesController } from './NetworkDevicesController';
import type { NetworkDevicesIpc } from './NetworkDevicesController';

import type { RemoteAccessStatus } from '@pkg/shared/remoteAccess';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const emit = defineEmits<{ (event: 'open-account-settings'): void }>();
const status = ref<RemoteAccessStatus | null>(null);
const busy = ref(false);
const notice = ref('');
const errorText = ref('');
const networkDevices = shallowReactive(new NetworkDevicesController({
  ipc: ipcRenderer as unknown as NetworkDevicesIpc,
  confirmAction: message => window.confirm(message),
}));

const networkStatus = computed(() => status.value?.tailscale ?? null);
const enabled = computed(() => Boolean(status.value?.config.enabled && status.value?.serverRunning));
const hasBlockingIssue = computed(() => Boolean(networkStatus.value?.issues.some(issue => issue.severity === 'error')));
const toggleSubtitle = computed(() => {
  if (!networkStatus.value) return 'Checking your Sulla network…';
  if (!networkStatus.value.connected) return 'Turn on Your Sulla network above before enabling mobile access.';
  if (enabled.value && networkStatus.value.serveActive) return 'Remote Access is ready for devices on your Sulla network.';

  return 'Let devices signed in to your Sulla account open your chat tabs and start new threads.';
});

function syncStatus(next: RemoteAccessStatus) {
  status.value = next;
  errorText.value = '';
}

function onStatusPush(_event: unknown, next: RemoteAccessStatus) {
  syncStatus(next);
}

async function loadStatus(probe = false) {
  busy.value = true;
  errorText.value = '';
  try {
    syncStatus(await ipcRenderer.invoke('remote-web:status', { probe }));
  } catch {
    errorText.value = 'Could not load Remote Access status. Try again.';
  } finally {
    busy.value = false;
  }
}

async function onToggle(nextEnabled: boolean) {
  busy.value = true;
  notice.value = '';
  errorText.value = '';
  try {
    const next = await ipcRenderer.invoke(nextEnabled ? 'remote-web:enable' : 'remote-web:disable');
    syncStatus(next);
    if (nextEnabled && next.serverRunning) {
      notice.value = next.tailscale.reachabilityOk ? 'Remote Access is ready.' : 'Remote Access is starting. Check again shortly.';
    } else if (!nextEnabled) {
      notice.value = 'Remote Access turned off.';
    }
  } catch {
    errorText.value = 'Could not update Remote Access. Try again.';
  } finally {
    busy.value = false;
  }
}

async function recheck() {
  busy.value = true;
  notice.value = '';
  errorText.value = '';
  try {
    syncStatus(await ipcRenderer.invoke('remote-web:recheck'));
    notice.value = 'Remote Access status refreshed.';
  } catch {
    errorText.value = 'Could not refresh Remote Access status. Try again.';
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  ipcRenderer.on('remote-web:status-changed', onStatusPush);
  void networkDevices.mount();
  void loadStatus(true);
});

onBeforeUnmount(() => {
  ipcRenderer.removeListener('remote-web:status-changed', onStatusPush);
  networkDevices.dispose();
});
</script>

<template>
  <div>
    <div class="ph">
      <div>
        <h1>Remote Access</h1>
        <p>Reach your open Sulla chat tabs and start new threads from devices on your Sulla network.</p>
      </div>
    </div>

    <BuiltInTailscaleCard :network-devices="networkDevices" @open-account-settings="emit('open-account-settings')" />

    <p v-if="errorText" class="sn-banner sn-error-banner" role="alert">{{ errorText }}</p>
    <p v-if="notice" class="sn-banner sn-success-banner" role="status">{{ notice }}</p>

    <PrefCard id="network-devices" title="Devices" subtitle="Everything signed in to your Sulla account.">
      <template #actions>
        <span class="sn-count">{{ networkDevices.approvedDevices.length }} approved</span>
      </template>

      <div v-if="networkDevices.pendingDevices.length" class="sn-pending-list" aria-label="Devices waiting for approval">
        <div v-for="device in networkDevices.pendingDevices" :key="device.deviceId" class="sn-pending-row">
          <span class="sn-device-icon" aria-hidden="true">
            <svg v-if="device.deviceType === 'phone'" viewBox="0 0 16 16"><path d="M5 1.5h6v13H5zM7.5 12.25h1" /></svg>
            <svg v-else viewBox="0 0 16 16"><path d="M3 3.5h10v7H3zM1.5 12.5h13" /></svg>
          </span>
          <div class="sn-device-main"><b>{{ device.hostName }} wants to join</b><small>{{ networkDevices.requestSubtitle(device) }}</small></div>
          <div class="sn-device-actions">
            <button type="button" class="sn-action" :disabled="Boolean(networkDevices.busyDeviceId)" @click="networkDevices.denyDevice(device.deviceId)">Deny</button>
            <button type="button" class="sn-action primary" :disabled="Boolean(networkDevices.busyDeviceId)" @click="networkDevices.approveDevice(device.deviceId)">Approve</button>
          </div>
        </div>
      </div>

      <p v-if="networkDevices.errorMessage" class="sn-device-message" role="status">{{ networkDevices.errorMessage }}</p>
      <p v-else-if="networkDevices.loading && !networkDevices.devices.length" class="sn-device-message">Loading devices…</p>
      <p v-else-if="networkDevices.available && !networkDevices.approvedDevices.length && !networkDevices.pendingDevices.length" class="sn-device-message">No approved devices yet. Your first device joins automatically.</p>

      <div v-if="networkDevices.available && networkDevices.approvedDevices.length" class="sn-device-list" role="list" aria-label="Approved Sulla network devices">
        <div v-for="device in networkDevices.approvedDevices" :key="device.deviceId" class="sn-device-row" role="listitem">
          <span class="sn-device-icon" aria-hidden="true">
            <svg v-if="device.deviceType === 'phone'" viewBox="0 0 16 16"><path d="M5 1.5h6v13H5zM7.5 12.25h1" /></svg>
            <svg v-else viewBox="0 0 16 16"><path d="M3 3.5h10v7H3zM1.5 12.5h13" /></svg>
          </span>
          <div class="sn-device-main">
            <b>{{ device.hostName }} <span v-if="networkDevices.isCurrentDevice(device)" class="sn-you">This device</span></b>
            <small>{{ networkDevices.deviceTypeLabel(device.deviceType) }} · {{ networkDevices.presenceLabel(device) }}</small>
          </div>
          <span class="sn-route"><i :class="device.online ? 'online' : 'offline'" aria-hidden="true" />{{ networkDevices.routeLabel(device) }}</span>
          <button
            v-if="!networkDevices.isCurrentDevice(device)"
            type="button"
            class="sn-action danger"
            :disabled="Boolean(networkDevices.busyDeviceId)"
            @click="networkDevices.revokeDevice(device.deviceId)"
          >Revoke</button>
        </div>
      </div>
      <p class="sn-footnote">This device can't revoke itself. Use Turn off in the network card above.</p>
    </PrefCard>

    <PrefCard
      v-if="networkDevices.otherPeopleMacs.length"
      title="Other people’s devices"
      subtitle="Linked directly from another Sulla account on your local network."
    >
      <div class="sn-device-list" role="list" aria-label="Other people’s devices">
        <div v-for="device in networkDevices.otherPeopleMacs" :key="device.deviceId" class="sn-device-row" role="listitem">
          <span class="sn-device-icon" aria-hidden="true">
            <svg viewBox="0 0 16 16"><path d="M3 3.5h10v7H3zM1.5 12.5h13" /></svg>
          </span>
          <div class="sn-device-main">
            <b>{{ device.hostName }}</b>
            <small>{{ networkDevices.presenceLabel(device) }}</small>
          </div>
          <span class="sn-route"><i :class="device.online ? 'online' : 'offline'" aria-hidden="true" />{{ networkDevices.routeLabel(device) }}</span>
          <button
            type="button"
            class="sn-action danger"
            :disabled="Boolean(networkDevices.busyDeviceId)"
            :aria-label="`Remove ${device.hostName} from your Sulla network`"
            @click="networkDevices.revokeDevice(device.deviceId)"
          >Remove</button>
        </div>
      </div>
    </PrefCard>

    <MacLinkNetworkTrustPanel />
    <MacLinkPairingPanel />

    <PrefCard title="Mobile Remote Access">
      <PrefRow title="Enable Remote Access on this device" :subtitle="toggleSubtitle">
        <PrefToggle
          :model-value="enabled"
          :disabled="busy || (!enabled && hasBlockingIssue)"
          label="Enable Remote Access on this device"
          @update:model-value="onToggle"
        />
      </PrefRow>
      <PrefRow title="Remote Access status" :subtitle="networkStatus ? `Last checked ${new Date(networkStatus.checkedAt).toLocaleTimeString()}` : 'Checking…'">
        <button type="button" class="sn-action" :disabled="busy" @click="recheck">{{ busy ? 'Checking…' : 'Re-check status' }}</button>
      </PrefRow>
    </PrefCard>
  </div>
</template>

<style scoped>
.sn-banner { padding: 10px 12px; border-radius: 8px; margin: 8px 0 12px; font-size: 13px; }
.sn-error-banner { background: rgba(239, 68, 68, .14); border: 1px solid rgba(239, 68, 68, .35); color: var(--text-error); }
.sn-success-banner { background: rgba(16, 185, 129, .14); border: 1px solid rgba(16, 185, 129, .35); color: var(--text-success); }
.sn-count { color: var(--text-secondary); font-size: 11.5px; font-variant-numeric: tabular-nums; }
.sn-pending-list, .sn-device-list { display: grid; }
.sn-pending-row, .sn-device-row { display: flex; align-items: center; gap: 10px; min-width: 0; padding: 11px 16px; border-bottom: 1px solid var(--border-default); }
.sn-pending-row { background: color-mix(in srgb, var(--status-warning) 8%, transparent); }
.sn-device-icon { display: grid; place-items: center; width: 28px; height: 28px; flex: none; border-radius: 7px; background: var(--bg-surface-alt); color: var(--text-secondary); }
.sn-device-icon svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.25; }
.sn-device-main { display: grid; gap: 3px; flex: 1; min-width: 0; }
.sn-device-main b, .sn-device-main small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sn-device-main b { font-size: 12.5px; font-weight: 600; }
.sn-device-main small { color: var(--text-secondary); font-size: 11.5px; }
.sn-device-actions { display: flex; flex: none; gap: 6px; }
.sn-action { min-height: 28px; padding: 0 9px; border: 1px solid var(--border-strong); border-radius: 7px; background: transparent; color: var(--text-primary); font: 500 11.5px var(--font-body); cursor: pointer; }
.sn-action.primary { border-color: var(--accent); background: var(--accent); color: #fff; }
.sn-action.danger { color: var(--text-error); border-color: color-mix(in srgb, var(--status-error) 45%, transparent); }
.sn-action:disabled { opacity: .45; cursor: not-allowed; }
.sn-you { display: inline-block; margin-left: 5px; padding: 1px 5px; border-radius: 4px; background: var(--bg-surface-alt); color: var(--text-secondary); font-size: 10px; font-weight: 500; vertical-align: 1px; }
.sn-route { display: inline-flex; align-items: center; gap: 6px; flex: none; color: var(--text-secondary); font-size: 11.5px; white-space: nowrap; }
.sn-route i { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--text-muted); }
.sn-route i.online { background: var(--status-success); }
.sn-route i.offline { background: var(--text-muted); }
.sn-device-message { padding: 8px 16px; margin: 0; color: var(--text-secondary); font-size: 12px; line-height: 1.45; }
.sn-footnote { padding: 10px 16px 2px; margin: 0; color: var(--text-muted); font-size: 11px; }
@media (max-width: 640px) {
  .sn-pending-row, .sn-device-row { align-items: flex-start; flex-wrap: wrap; }
  .sn-device-main { flex-basis: calc(100% - 42px); }
  .sn-device-actions, .sn-route { margin-left: 38px; }
}
</style>

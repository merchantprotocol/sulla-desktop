<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->

<script setup lang="ts">
import { onBeforeUnmount, onMounted, shallowReactive } from 'vue';

import PrefCard from '../PrefCard.vue';

import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { TailscaleCardController } from './TailscaleCardController';
import type { TailnetCardIpc } from './TailscaleCardController';
import type { NetworkDevicesController } from './NetworkDevicesController';

const props = defineProps<{ networkDevices: NetworkDevicesController }>();
const emit = defineEmits<{ (event: 'open-account-settings'): void }>();

const card = shallowReactive(new TailscaleCardController({ ipc: ipcRenderer as unknown as TailnetCardIpc }));
const LICENSES_URL = 'https://github.com/praxeic/sulla-desktop/blob/epic/sulla-network/LICENSES/Tailscale-BSD-3-Clause.txt';

const openLicenses = () => { window.open(LICENSES_URL, '_blank', 'noopener,noreferrer'); };

onMounted(() => { void card.mount(); });
onBeforeUnmount(() => card.dispose());
</script>

<template>
  <PrefCard title="Your Sulla network" subtitle="Built into Sulla. Connects your devices using your Sulla account.">
    <template #actions>
      <span class="sn-pill" :class="card.statusTone" aria-live="polite">{{ card.statusLabel }}</span>
    </template>

    <div class="sn-card-body">
      <template v-if="card.phase === 'connected'">
        <dl class="sn-kv">
          <dt>This device</dt><dd>{{ card.nodeName }}</dd>
          <dt>Network</dt><dd>{{ card.networkName }}</dd>
          <dt>Address</dt><dd class="sn-num">{{ card.nodeAddress }}</dd>
        </dl>
        <div v-if="props.networkDevices.approvedDevices.length" class="sn-device-list" role="list" aria-label="Devices on your Sulla account">
          <div v-for="device in props.networkDevices.approvedDevices" :key="device.deviceId" class="sn-device" role="listitem">
            <span class="sn-device-name">
              {{ device.hostName }}
              <small>{{ props.networkDevices.isCurrentDevice(device) ? 'This device' : props.networkDevices.presenceLabel(device) }}</small>
            </span>
            <span class="sn-route"><i :class="device.online ? 'online' : 'offline'" aria-hidden="true" />{{ props.networkDevices.routeLabel(device) }}</span>
          </div>
        </div>
        <p v-else-if="!props.networkDevices.loading && props.networkDevices.available" class="sn-note">No other approved devices yet.</p>
        <div v-if="props.networkDevices.errorMessage" class="sn-note" role="status">{{ props.networkDevices.errorMessage }}</div>
        <div class="sn-acts sn-split">
          <span class="sn-note">Signed in to Sulla</span>
          <span class="sn-acts">
            <a class="sn-link" href="#network-devices">Manage devices</a>
            <button type="button" class="sn-btn" :disabled="card.busy" @click="card.turnOff">Turn off</button>
          </span>
        </div>
      </template>

      <template v-else-if="card.phase === 'pending-approval'">
        <div class="sn-state"><i class="sn-dot spin" aria-hidden="true" /><span><b>Waiting for approval.</b> Approve this device on one of your other devices.</span></div>
        <p class="sn-lead">This device connects as soon as you approve it. No code is needed.</p>
        <div class="sn-acts sn-split"><span class="sn-note">Signed in to Sulla</span><button type="button" class="sn-btn" :disabled="card.busy" @click="card.turnOff">Turn off</button></div>
      </template>

      <template v-else-if="card.phase === 'off'">
        <div class="sn-state"><i class="sn-dot off" aria-hidden="true" /><span><b>Off.</b> This device isn't on your Sulla network, and nothing is listening.</span></div>
        <p class="sn-lead">Remote Access and device pairing are paused. Your devices stay approved, so turning it back on needs no new approval.</p>
        <div class="sn-acts"><button type="button" class="sn-btn primary" :disabled="card.busy" @click="card.turnOn">Turn on</button></div>
      </template>

      <template v-else-if="card.phase === 'waiting-for-cloud'">
        <div class="sn-state" role="status"><i class="sn-dot warn" aria-hidden="true" /><span><b>Waiting for Sulla Cloud.</b> Your connected devices keep working. New devices can join once Cloud is back.</span></div>
        <div class="sn-acts"><button type="button" class="sn-btn" :disabled="card.busy" @click="card.turnOff">Turn off</button></div>
      </template>

      <template v-else-if="card.phase === 'denied' || card.phase === 'revoked'">
        <div class="sn-state" role="status"><i class="sn-dot bad" aria-hidden="true" /><span><b>{{ card.phase === 'denied' ? 'This device was denied access.' : 'This device’s access was revoked.' }}</b> It can't reach your other devices.</span></div>
        <p class="sn-lead">Sign in again to request access on an already-approved device.</p>
      </template>

      <template v-else-if="card.phase === 'signed-out'">
        <div class="sn-acts sn-split"><span>Sign in to Sulla to connect this device.</span><button type="button" class="sn-btn primary" @click="emit('open-account-settings')">Sign in to Sulla</button></div>
      </template>

      <template v-else>
        <div class="sn-error" role="alert">
          <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" /><path d="M8 4.75v3.75M8 11h.01" /></svg>
          <span>{{ card.errorMessage || "This device couldn't connect. Check that it's online, then try again." }}</span>
        </div>
        <div class="sn-acts"><button type="button" class="sn-btn" :disabled="card.busy" @click="card.tryAgain">Try again</button></div>
      </template>
    </div>

    <div class="sn-foot">Built on open-source networking code that ships with Sulla · <button type="button" class="sn-link" @click="openLicenses">Open-source licenses</button></div>
  </PrefCard>
</template>

<style scoped>
.sn-card-body { display: grid; gap: 10px; padding: 14px 18px; font-size: 13px; }
.sn-pill { white-space: nowrap; border-radius: 999px; padding: 3px 9px; font-size: 11px; font-weight: 600; }
.sn-pill.ok { background: var(--bg-success); color: var(--text-success); }
.sn-pill.muted { background: rgba(148, 163, 184, .14); color: var(--text-secondary); }
.sn-pill.warn { background: var(--bg-warning); color: var(--text-warning); }
.sn-pill.bad { background: var(--bg-error); color: var(--text-error); }
.sn-lead { margin: 0; color: var(--text-secondary); font-size: 12.5px; line-height: 1.5; }
.sn-state { display: flex; align-items: center; gap: 10px; line-height: 1.45; }
.sn-state b { font-weight: 600; }
.sn-acts { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sn-split { justify-content: space-between; }
.sn-btn { height: 30px; padding: 0 11px; border: 1px solid var(--border-strong); border-radius: 7px; background: var(--bg-page); color: var(--text-primary); font: 500 12.5px var(--font-body); cursor: pointer; }
.sn-btn:hover:not(:disabled) { background: var(--bg-surface); }
.sn-btn:disabled { opacity: .45; cursor: not-allowed; }
.sn-btn.primary { border-color: var(--accent); background: var(--accent); color: #fff; }
.sn-link { padding: 0; border: 0; background: none; color: var(--text-link); font: inherit; cursor: pointer; text-decoration: none; }
.sn-link:hover { text-decoration: underline; }
.sn-device-list { display: grid; gap: 7px; padding: 2px 0; }
.sn-device { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 0; }
.sn-device-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sn-device-name small { display: block; overflow: hidden; color: var(--text-secondary); font-size: 11.5px; text-overflow: ellipsis; }
.sn-route { display: inline-flex; align-items: center; gap: 6px; flex: none; color: var(--text-secondary); font-size: 11.5px; }
.sn-route i, .sn-dot { display: inline-block; width: 8px; height: 8px; flex: none; border-radius: 50%; background: var(--text-muted); }
.sn-route i.online, .sn-dot.ok { background: var(--status-success); }
.sn-route i.offline, .sn-dot.off { background: var(--text-muted); }
.sn-dot.warn { background: var(--status-warning); }
.sn-dot.bad { background: var(--status-error); }
.sn-dot.spin { border: 2px solid var(--border-default); border-top-color: var(--accent); background: transparent; animation: sn-spin .7s linear infinite; }
.sn-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 16px; margin: 0; font-size: 12.5px; }
.sn-kv dt { color: var(--text-secondary); }
.sn-kv dd { margin: 0; overflow-wrap: anywhere; }
.sn-num { font-variant-numeric: tabular-nums; }
.sn-note { margin: 0; color: var(--text-secondary); font-size: 11.5px; line-height: 1.4; }
.sn-error { display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border: 1px solid color-mix(in srgb, var(--status-error) 30%, transparent); border-radius: 8px; background: var(--bg-error); font-size: 12.5px; line-height: 1.45; }
.sn-error svg { width: 16px; height: 16px; flex: none; margin-top: 1px; fill: none; stroke: var(--text-error); stroke-width: 1.4; }
.sn-foot { padding: 10px 18px; border-top: 1px solid var(--border-default); color: var(--text-muted); font-size: 11.5px; }
@keyframes sn-spin { to { transform: rotate(360deg); } }
</style>

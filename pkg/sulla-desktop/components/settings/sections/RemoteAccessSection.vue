<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

import PrefCard from '../PrefCard.vue';
import PrefRow from '../PrefRow.vue';
import PrefToggle from '../PrefToggle.vue';
import MacLinkPairingPanel from './MacLinkPairingPanel.vue';
import MacLinkNetworkTrustPanel from './MacLinkNetworkTrustPanel.vue';
import BuiltInTailscaleCard from './BuiltInTailscaleCard.vue';

import type { RemoteAccessStatus } from '@pkg/shared/remoteAccess';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const status = ref<RemoteAccessStatus | null>(null);
const busy = ref(false);
const notice = ref('');
const errorText = ref('');
const httpsPortInput = ref(8443);
const extraLoginsInput = ref('');

const ts = computed(() => status.value?.tailscale ?? null);
const enabled = computed(() => Boolean(status.value?.config.enabled && status.value?.serverRunning));
const hasBlockingIssue = computed(() => Boolean(ts.value?.issues.some(i => i.severity === 'error')));

const toggleSubtitle = computed(() => {
  if (!ts.value) return 'Checking Tailscale installation and connection…';
  if (!ts.value.installed) return 'Sign in to Tailscale above to enable private mobile PWA access.';
  if (!ts.value.connected) return `Tailscale is ${ ts.value.backendState }. Sign in to Tailscale above to enable.`;
  if (enabled.value && ts.value.serveUrl) return `Serving mobile PWA privately at ${ ts.value.serveUrl }`;
  return 'Expose a private, installable mobile PWA for open chat tabs and new threads over your tailnet.';
});

function syncInputs(next: RemoteAccessStatus) {
  status.value = next;
  httpsPortInput.value = next.config.httpsPort;
  extraLoginsInput.value = next.config.allowedLogins.join(', ');
  errorText.value = next.lastError ?? '';
}

function onStatusPush(_event: unknown, next: RemoteAccessStatus) {
  syncInputs(next);
}

async function loadStatus(probe = false) {
  busy.value = true;
  errorText.value = '';
  try {
    const next = await ipcRenderer.invoke('remote-web:status', { probe });
    syncInputs(next);
  } catch (err) {
    errorText.value = err instanceof Error ? err.message : String(err);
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
    syncInputs(next);
    if (nextEnabled && next.serverRunning && next.tailscale.serveActive) {
      notice.value = next.tailscale.reachabilityOk
        ? 'Tailscale Remote Access is live and verified.'
        : 'Tailscale Serve configured. Verify HTTPS reachability below.';
    } else if (!nextEnabled) {
      notice.value = 'Tailscale Remote Access turned off.';
    }
  } catch (err) {
    errorText.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

async function recheck() {
  busy.value = true;
  notice.value = '';
  errorText.value = '';
  try {
    const next = await ipcRenderer.invoke('remote-web:recheck');
    syncInputs(next);
    notice.value = 'Tailscale status refreshed.';
  } catch (err) {
    errorText.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

async function saveNetworkConfig() {
  busy.value = true;
  notice.value = '';
  errorText.value = '';
  try {
    const allowedLogins = extraLoginsInput.value
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    const next = await ipcRenderer.invoke('remote-web:update-config', {
      httpsPort: Number(httpsPortInput.value) || 8443,
      allowedLogins,
    });
    syncInputs(next);
    notice.value = 'Remote access settings saved.';
  } catch (err) {
    errorText.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

async function toggleLoginLock(requireLogin: boolean) {
  busy.value = true;
  try {
    syncInputs(await ipcRenderer.invoke('remote-web:update-config', { requireTailscaleLogin: requireLogin }));
  } finally {
    busy.value = false;
  }
}

async function startPairing() {
  busy.value = true;
  notice.value = '';
  try {
    syncInputs(await ipcRenderer.invoke('remote-web:start-pairing'));
    notice.value = 'Scan the code within 10 minutes. It works for one device only.';
  } finally {
    busy.value = false;
  }
}

async function cancelPairing() {
  busy.value = true;
  notice.value = '';
  try {
    syncInputs(await ipcRenderer.invoke('remote-web:cancel-pairing'));
  } finally {
    busy.value = false;
  }
}

const nowMs = ref(Date.now());
let clockTimer: ReturnType<typeof setInterval> | null = null;
const pairingRemaining = computed(() => {
  const expiresAt = status.value?.pairingExpiresAt;
  if (!expiresAt) return '';
  const secs = Math.max(0, Math.round((Date.parse(expiresAt) - nowMs.value) / 1000));
  return `${ Math.floor(secs / 60) }:${ String(secs % 60).padStart(2, '0') }`;
});

async function revokeSession(sessionId: string) {
  busy.value = true;
  try {
    syncInputs(await ipcRenderer.invoke('remote-web:revoke-session', sessionId));
  } finally {
    busy.value = false;
  }
}

async function revokeAll() {
  busy.value = true;
  notice.value = '';
  try {
    syncInputs(await ipcRenderer.invoke('remote-web:revoke-all'));
    notice.value = 'All paired mobile devices have been disconnected.';
  } finally {
    busy.value = false;
  }
}

async function copyText(text: string | null | undefined, label: string) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    notice.value = `${ label } copied to clipboard.`;
  } catch {
    errorText.value = `Could not copy ${ label.toLowerCase() }.`;
  }
}

function openExternal(url: string) {
  window.open(url, '_blank', 'noopener,noreferrer');
}

onMounted(() => {
  ipcRenderer.on('remote-web:status-changed', onStatusPush);
  clockTimer = setInterval(() => { nowMs.value = Date.now(); }, 1000);
  void loadStatus(true);
});

onBeforeUnmount(() => {
  ipcRenderer.removeListener('remote-web:status-changed', onStatusPush);
  if (clockTimer) clearInterval(clockTimer);
  clockTimer = null;
});
</script>

<template>
  <div>
    <div class="ph">
      <div>
        <h1>Tailscale Remote Access</h1>
        <p>Control your open Sulla chat tabs and start new threads from an installable mobile PWA over your own Tailscale tailnet — no cloud relay required.</p>
      </div>
    </div>

    <BuiltInTailscaleCard />

    <p v-if="errorText" class="ts-banner ts-err">{{ errorText }}</p>
    <p v-if="notice" class="ts-banner ts-ok">{{ notice }}</p>

    <PrefCard title="Tailscale Mobile PWA">
      <PrefRow title="Enable Tailscale Remote Access" :subtitle="toggleSubtitle">
        <PrefToggle
          :model-value="enabled"
          :disabled="busy || (!enabled && hasBlockingIssue)"
          label="Enable Tailscale Remote Access"
          @update:model-value="onToggle"
        />
      </PrefRow>

      <PrefRow title="Verify Tailscale & connection" :subtitle="ts ? `Last checked ${ new Date(ts.checkedAt).toLocaleTimeString() }` : 'Checking…'">
        <button type="button" class="ts-btn" :disabled="busy" @click="recheck">
          {{ busy ? 'Checking…' : 'Re-check Tailscale' }}
        </button>
      </PrefRow>
    </PrefCard>

    <PrefCard v-if="ts" title="Tailscale Preflight Checklist">
      <PrefRow
        title="1. Tailscale Installed"
        :subtitle="ts.installed ? `CLI detected at ${ ts.binaryPath }` : 'Not found in standard macOS/Linux paths'"
      >
        <span class="ts-pill" :class="ts.installed ? 'ok' : 'bad'">{{ ts.installed ? 'Installed' : 'Missing' }}</span>
      </PrefRow>

      <PrefRow
        title="2. Tailnet Connected"
        :subtitle="ts.connected ? `${ ts.tailnetName || 'Tailnet' } · ${ ts.tailscaleIp || '' } (${ ts.tailscaleUserLogin || 'signed in' })` : `State: ${ ts.backendState }`"
      >
        <span class="ts-pill" :class="ts.connected ? 'ok' : 'bad'">{{ ts.connected ? 'Connected' : ts.backendState }}</span>
      </PrefRow>

      <PrefRow
        title="3. MagicDNS & HTTPS Certificates"
        :subtitle="ts.dnsName ? `${ ts.dnsName } · HTTPS certs ${ ts.httpsCertsEnabled ? 'enabled' : 'disabled' }` : 'Enable MagicDNS & HTTPS in Tailscale DNS settings'"
      >
        <span class="ts-pill" :class="ts.dnsName && ts.httpsCertsEnabled ? 'ok' : 'bad'">
          {{ ts.dnsName && ts.httpsCertsEnabled ? 'Ready' : 'Action needed' }}
        </span>
      </PrefRow>

      <PrefRow
        title="4. Tailscale Serve & Live Probe"
        :subtitle="ts.serveActive ? `${ ts.serveUrl } → ${ ts.serveTarget }${ ts.reachabilityOk ? ' (verified)' : '' }` : 'Turn on Remote Access above to configure Tailscale Serve'"
      >
        <span class="ts-pill" :class="ts.serveActive && ts.reachabilityOk ? 'ok' : ts.serveActive ? 'warn' : 'muted'">
          {{ ts.serveActive && ts.reachabilityOk ? 'Verified' : ts.serveActive ? 'Serving' : 'Off' }}
        </span>
      </PrefRow>

      <div v-for="issue in ts.issues" :key="issue.code" class="ts-issue" :class="issue.severity">
        <div>
          <strong>{{ issue.title }}</strong>
          <p>{{ issue.detail }}</p>
        </div>
        <button
          v-if="issue.actionUrl && issue.actionLabel"
          type="button"
          class="ts-btn"
          @click="openExternal(issue.actionUrl)"
        >
          {{ issue.actionLabel }}
        </button>
      </div>
    </PrefCard>

    <MacLinkNetworkTrustPanel />
    <MacLinkPairingPanel />

    <PrefCard v-if="enabled && !status?.pairingUrl" title="Connect & Install Mobile PWA">
      <div class="ts-pair-info">
        <p>Pairing codes work once and expire after 10 minutes. Make a new one each time you add a phone.</p>
        <div class="ts-code-row">
          <button type="button" class="ts-btn" :disabled="busy" @click="startPairing">Pair a device</button>
        </div>
        <small>{{ status?.openChatTabs ?? 0 }} open chat tab(s) · {{ status?.connectedClients ?? 0 }} live phone connection(s)</small>
      </div>
    </PrefCard>

    <PrefCard v-if="enabled && status?.pairingUrl" title="Connect & Install Mobile PWA">
      <div class="ts-pair-grid">
        <div v-if="status.pairingQrSvg" class="ts-qr" v-html="status.pairingQrSvg" />
        <div class="ts-pair-info">
          <p><strong>Scan with your phone camera</strong> while Tailscale VPN is on. Sulla Remote will pair automatically, run a 4-point Tailscale confirmation check, and guide you to Add to Home Screen.</p>
          <div class="ts-code-row">
            <code>{{ ts?.serveUrl }}</code>
            <button type="button" class="ts-btn" @click="copyText(ts?.serveUrl, 'URL')">Copy URL</button>
          </div>
          <div class="ts-code-row">
            <code>{{ status.pairingToken }}</code>
            <button type="button" class="ts-btn" @click="copyText(status.pairingToken, 'Pairing code')">Copy Code</button>
            <button type="button" class="ts-btn" :disabled="busy" @click="startPairing">New code</button>
            <button type="button" class="ts-btn" :disabled="busy" @click="cancelPairing">Cancel</button>
          </div>
          <small v-if="pairingRemaining">One-time code · expires in {{ pairingRemaining }}</small>
          <small>{{ status.openChatTabs }} open chat tab(s) · {{ status.connectedClients }} live phone connection(s)</small>
        </div>
      </div>
    </PrefCard>

    <PrefCard v-if="status" title="Tailscale Port & Identity Lock">
      <PrefRow title="Tailscale HTTPS Port" subtitle="Dedicated tailnet HTTPS port for Sulla (8443 avoids conflicting with port 443).">
        <div class="ts-inline">
          <input v-model.number="httpsPortInput" type="number" min="1" max="65535" class="ts-input ts-port" />
          <button type="button" class="ts-btn" :disabled="busy" @click="saveNetworkConfig">Apply</button>
        </div>
      </PrefRow>

      <PrefRow
        title="Lock to your Tailscale identity"
        :subtitle="ts?.tailscaleUserLogin ? `Only allow ${ ts.tailscaleUserLogin } (plus any extra logins below) via Tailscale-User-Login.` : 'Verify Tailscale-User-Login headers on every request.'"
      >
        <PrefToggle
          :model-value="status.config.requireTailscaleLogin"
          :disabled="busy"
          label="Lock to your Tailscale identity"
          @update:model-value="toggleLoginLock"
        />
      </PrefRow>

      <PrefRow
        v-if="status.config.requireTailscaleLogin"
        title="Additional allowed Tailscale logins"
        subtitle="Optional comma-separated Tailscale emails permitted to pair."
        layout="col"
      >
        <div class="ts-inline">
          <input v-model="extraLoginsInput" type="text" class="ts-input" placeholder="teammate@example.com" />
          <button type="button" class="ts-btn" :disabled="busy" @click="saveNetworkConfig">Save</button>
        </div>
      </PrefRow>
    </PrefCard>

    <PrefCard v-if="status" title="Paired Mobile Devices">
      <div v-if="!status.sessions.length" class="ts-empty">
        No mobile devices paired yet. Enable Tailscale Remote Access above and click Pair a device, then scan the QR code from your phone.
      </div>
      <PrefRow
        v-for="session in status.sessions"
        :key="session.sessionId"
        :title="session.deviceName"
        :subtitle="`${ session.tailscaleLogin || 'Local' } · Last active ${ new Date(session.lastSeenAt).toLocaleString() }`"
      >
        <button type="button" class="ts-btn ts-danger" :disabled="busy" @click="revokeSession(session.sessionId)">
          Revoke
        </button>
      </PrefRow>
      <PrefRow v-if="status.sessions.length > 1" title="Disconnect all devices" subtitle="Immediately revokes every paired phone session.">
        <button type="button" class="ts-btn ts-danger" :disabled="busy" @click="revokeAll">Revoke All</button>
      </PrefRow>
    </PrefCard>
  </div>
</template>

<style scoped>
.ts-banner { padding: 10px 12px; border-radius: 8px; margin-bottom: 12px; font-size: 13px; }
.ts-err { background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.35); color: #fca5a5; }
.ts-ok { background: rgba(16, 185, 129, 0.14); border: 1px solid rgba(16, 185, 129, 0.35); color: #6ee7b7; }
.ts-pill { font-size: 11px; font-weight: 600; padding: 3px 9px; border-radius: 999px; }
.ts-pill.ok { background: rgba(16, 185, 129, 0.16); color: #34d399; }
.ts-pill.warn { background: rgba(245, 158, 11, 0.16); color: #fbbf24; }
.ts-pill.bad { background: rgba(239, 68, 68, 0.16); color: #f87171; }
.ts-pill.muted { background: rgba(148, 163, 184, 0.14); color: var(--text-muted, #94a3b8); }
.ts-btn { padding: 6px 11px; border-radius: 7px; border: 1px solid var(--border-color, rgba(148, 163, 184, 0.28)); background: transparent; color: inherit; font-size: 12.5px; cursor: pointer; }
.ts-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.ts-btn.ts-danger { color: #f87171; border-color: rgba(248, 113, 113, 0.45); }
.ts-issue { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; margin-top: 8px; border-radius: 8px; font-size: 12.5px; background: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.3); }
.ts-issue.warning { background: rgba(245, 158, 11, 0.1); border-color: rgba(245, 158, 11, 0.3); }
.ts-issue p { margin: 3px 0 0; opacity: 0.85; }
.ts-pair-grid { display: flex; gap: 16px; align-items: flex-start; padding: 8px 0; flex-wrap: wrap; }
.ts-qr { width: 164px; height: 164px; padding: 8px; background: #fff; border-radius: 10px; flex-shrink: 0; }
.ts-qr :deep(svg) { width: 100%; height: 100%; display: block; }
.ts-pair-info { flex: 1; min-width: 240px; display: flex; flex-direction: column; gap: 8px; font-size: 13px; }
.ts-pair-info p { margin: 0; }
.ts-code-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ts-code-row code { padding: 4px 8px; border-radius: 6px; background: rgba(148, 163, 184, 0.12); font-size: 12px; word-break: break-all; }
.ts-inline { display: flex; gap: 8px; align-items: center; width: 100%; }
.ts-input { padding: 6px 9px; border-radius: 7px; border: 1px solid var(--border-color, rgba(148, 163, 184, 0.28)); background: transparent; color: inherit; font-size: 13px; flex: 1; }
.ts-port { max-width: 96px; flex: 0 0 auto; }
.ts-empty { padding: 8px 0; font-size: 13px; opacity: 0.75; }
</style>

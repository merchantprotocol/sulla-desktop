<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import PrefCard from '../PrefCard.vue';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { MacLinkPeersClient, type MacLinkDiscovery, type MacLinkPairCode, type MacLinkPeer, type MacLinkPairResult } from '@pkg/pages/chat/services/MacLinkPeersClient';

const client = new MacLinkPeersClient(ipcRenderer as unknown as ConstructorParameters<typeof MacLinkPeersClient>[0]);
const discovery = ref<MacLinkDiscovery>();
const peers = ref<MacLinkPeer[]>([]);
const selectedDnsName = ref('');
const targetAddress = ref('');
const joinCode = ref('');
const pairCode = ref<MacLinkPairCode>();
const busy = ref(false);
const errorText = ref('');
const notice = ref('');
const now = ref(Date.now());
const editingDeviceId = ref('');
const renameValue = ref('');
let unsubscribe: (() => void) | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

const availableMacs = computed(() => discovery.value?.macs.filter(mac => !mac.paired) ?? []);
const tailnetGuidance = computed(() => {
  switch (discovery.value?.tailscale) {
    case 'not-installed': return 'Tailscale isn’t installed here. You can still pair using a .local name or LAN address when both Macs share a network.';
    case 'not-running': return 'Tailscale isn’t running here. Use a .local or LAN address if both Macs share a network, or start Tailscale on both.';
    case 'logged-out': return 'This Mac isn’t signed in to your tailnet as you. Sign in to pair by tailnet name, or use a local-network address.';
    case 'ok': return 'Both Macs need Sulla open and reachable over the same network or tailnet.';
    default: return 'Checking Tailscale and the Macs on your tailnet…';
  }
});
const codeRemaining = computed(() => {
  if (!pairCode.value) return '';
  const expires = typeof pairCode.value.expiresAt === 'number'
    ? (pairCode.value.expiresAt < 1_000_000_000_000 ? pairCode.value.expiresAt * 1000 : pairCode.value.expiresAt)
    : Date.parse(pairCode.value.expiresAt);
  const seconds = Number.isFinite(expires) ? Math.max(0, Math.ceil((expires - now.value) / 1000)) : 0;
  return `${ Math.floor(seconds / 60) }:${ String(seconds % 60).padStart(2, '0') }`;
});

async function refresh(): Promise<void> {
  busy.value = true;
  errorText.value = '';
  try {
    const [nextDiscovery, nextPeers] = await Promise.all([client.discover(), client.peers()]);
    discovery.value = nextDiscovery;
    peers.value = nextPeers;
    if (!availableMacs.value.some(mac => mac.dnsName === selectedDnsName.value)) {
      selectedDnsName.value = availableMacs.value.find(mac => mac.online)?.dnsName ?? '';
    }
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
  }
}

function showPairError(result: Extract<MacLinkPairResult, { ok: false }>): string {
  const messages: Record<typeof result.reason, string> = {
    'bad-code': 'That code doesn’t match. Check the other Mac and try again.',
    expired: 'That code expired. Ask the other Mac to show a new one.',
    locked: 'Too many wrong codes. Ask the other Mac to show a new code.',
    'different-login': 'These Macs are signed in to different Tailscale accounts. Sign in to the same account on both.',
    unreachable: 'That Mac isn’t reachable. Check that Sulla is open on it and both Macs are on the same network or tailnet.',
    'tailscale-missing': 'No shared route was found. Check the local network, or sign in to Tailscale on both Macs.',
    'already-paired': 'These Macs are already paired.',
    error: result.message || 'Pairing didn’t finish. Check both Macs and try again.',
  };
  return messages[result.reason];
}

async function joinMac(): Promise<void> {
  errorText.value = '';
  notice.value = '';
  const normalizedCode = joinCode.value.replace(/[-\s]/g, '').toUpperCase();
  if (!targetAddress.value.trim() || !normalizedCode) {
    errorText.value = 'Choose a Mac or enter its address, then enter the code shown on it.';
    return;
  }
  if (!/^[0-9A-HJKMNP-TV-Z]{8}$/.test(normalizedCode)) {
    errorText.value = 'Enter the 8-character code shown on that Mac.';
    return;
  }
  busy.value = true;
  try {
    const result = await client.joinPair(targetAddress.value.trim(), normalizedCode);
    if (!result.ok) { errorText.value = showPairError(result); return; }
    notice.value = `Paired with ${ result.peer.name }. It’s in your device capsule now.`;
    joinCode.value = '';
    await refresh();
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
  }
}

async function startCode(): Promise<void> {
  busy.value = true;
  errorText.value = '';
  notice.value = '';
  try { pairCode.value = await client.startPairCode(); }
  catch (error) { errorText.value = error instanceof Error ? error.message : String(error); }
  finally { busy.value = false; }
}

async function cancelCode(): Promise<void> {
  busy.value = true;
  try { await client.cancelPairCode(); pairCode.value = undefined; }
  catch (error) { errorText.value = error instanceof Error ? error.message : String(error); }
  finally { busy.value = false; }
}

async function copyCode(): Promise<void> {
  if (!pairCode.value) return;
  try { await navigator.clipboard.writeText(formatCode(pairCode.value.code)); notice.value = 'Pairing code copied.'; }
  catch { errorText.value = 'Could not copy the pairing code.'; }
}

function beginRename(peer: MacLinkPeer): void {
  editingDeviceId.value = peer.deviceId;
  renameValue.value = peer.name;
}

async function saveRename(peer: MacLinkPeer): Promise<void> {
  const name = renameValue.value.trim();
  if (!name) { errorText.value = 'Enter a name for this Mac.'; return; }
  busy.value = true;
  errorText.value = '';
  try {
    await client.rename(peer.deviceId, name);
    editingDeviceId.value = '';
    await refresh();
  } catch (error) { errorText.value = error instanceof Error ? error.message : String(error); }
  finally { busy.value = false; }
}

async function revoke(peer: MacLinkPeer): Promise<void> {
  busy.value = true;
  errorText.value = '';
  try { await client.revoke(peer.deviceId); peers.value = peers.value.filter(item => item.deviceId !== peer.deviceId); }
  catch (error) { errorText.value = error instanceof Error ? error.message : String(error); }
  finally { busy.value = false; }
}

function lastSeen(value: string | number): string {
  const timestamp = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(timestamp)) return 'unknown';
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return 'just now';
  const units: [number, Intl.RelativeTimeFormatUnit][] = [[31_536_000, 'year'], [2_592_000, 'month'], [86_400, 'day'], [3_600, 'hour'], [60, 'minute']];
  const [divisor, unit] = units.find(([size]) => seconds >= size) ?? [60, 'minute'];
  return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(-Math.floor(seconds / divisor), unit);
}

function formatCode(code: string): string {
  const normalized = code.replace(/[-\s]/g, '').toUpperCase();
  return normalized.length === 8 ? `${ normalized.slice(0, 4) }-${ normalized.slice(4) }` : code;
}

watch(selectedDnsName, address => { targetAddress.value = address; });

onMounted(() => {
  unsubscribe = client.subscribe(nextPeers => { peers.value = nextPeers; });
  timer = setInterval(() => { now.value = Date.now(); }, 1000);
  void refresh();
});
onBeforeUnmount(() => {
  unsubscribe?.();
  if (timer) clearInterval(timer);
});
</script>

<template>
  <PrefCard title="Pair a Mac">
    <div class="mac-link-pairing">
      <p class="mac-link-intro">Let another of your Macs chat with this one and run agents here. Pair with a one-time code over your tailnet or local network; the phone QR pairing remains in the mobile access card below.</p>
      <div class="mac-link-columns">
        <section class="mac-link-side" aria-labelledby="mac-link-show-title">
          <div class="mac-link-side-heading">
            <div><h3 id="mac-link-show-title">Show a pairing code</h3><p>On this Mac, show a code for the other Mac to enter.</p></div>
            <span class="mac-link-pill" :class="discovery?.tailscale === 'ok' ? 'ok' : 'warn'">{{ discovery?.tailscale === 'ok' ? 'Tailnet ready' : 'Local address available' }}</span>
          </div>
          <p v-if="!pairCode" class="mac-link-guidance">{{ tailnetGuidance }}</p>
          <template v-else>
            <span class="mac-link-code" aria-label="One-time pairing code">{{ formatCode(pairCode.code) }}</span>
            <div class="mac-link-actions">
              <button type="button" class="mac-link-button" @click="copyCode">Copy code</button>
              <button type="button" class="mac-link-button" :disabled="busy" @click="startCode">New code</button>
              <button type="button" class="mac-link-button" :disabled="busy" @click="cancelCode">Cancel</button>
            </div>
            <small class="mac-link-muted">One-time code · expires in <span class="mac-link-numeric">{{ codeRemaining }}</span></small>
          </template>
          <button v-if="!pairCode" type="button" class="mac-link-button primary" :disabled="busy" @click="startCode">{{ busy ? 'Checking…' : 'Show pairing code' }}</button>
        </section>

        <section class="mac-link-side" aria-labelledby="mac-link-join-title">
          <div class="mac-link-side-heading">
            <div><h3 id="mac-link-join-title">Pair another Mac</h3><p>Choose a tailnet Mac or enter its local address, then enter the code it shows.</p></div>
            <button type="button" class="mac-link-button" :disabled="busy" @click="refresh">Refresh list</button>
          </div>
          <p v-if="discovery?.tailscale !== 'ok'" class="mac-link-guidance" role="status">{{ tailnetGuidance }}</p>
          <div class="mac-link-address-fields">
            <div class="mac-link-field">
              <label class="mac-link-label" for="mac-link-target">Macs on your tailnet</label>
              <select id="mac-link-target" v-model="selectedDnsName" class="mac-link-select" :disabled="busy || availableMacs.length === 0">
                <option value="">{{ availableMacs.length ? 'Select a Mac' : 'No Macs discovered' }}</option>
                <option v-for="mac in availableMacs" :key="mac.dnsName" :value="mac.dnsName" :disabled="!mac.online">
                  {{ mac.name }} · {{ mac.online ? mac.dnsName : 'Offline' }}
                </option>
              </select>
            </div>
            <div class="mac-link-field">
              <label class="mac-link-label" for="mac-link-address">Mac address</label>
              <input id="mac-link-address" v-model="targetAddress" class="mac-link-select" autocomplete="off" spellcheck="false" placeholder="imac.local or 192.168.1.42" />
            </div>
          </div>
          <label class="mac-link-label" for="mac-link-code">Code shown on that Mac</label>
          <div class="mac-link-code-entry">
            <input id="mac-link-code" v-model="joinCode" maxlength="12" placeholder="XXXX-XXXX" autocomplete="off" spellcheck="false" :aria-invalid="Boolean(errorText)" @keyup.enter="joinMac" />
            <button type="button" class="mac-link-button primary" :disabled="busy || !targetAddress.trim() || !joinCode.trim()" @click="joinMac">{{ busy ? 'Pairing…' : 'Pair' }}</button>
          </div>
          <p v-if="availableMacs.length === 0" class="mac-link-muted">No unpaired Macs were discovered. You can still enter a .local name or LAN address.</p>
        </section>
      </div>

      <p v-if="errorText" class="mac-link-message error" role="alert">{{ errorText }}</p>
      <p v-if="notice" class="mac-link-message success" role="status">{{ notice }}</p>

      <div class="mac-link-peers" aria-labelledby="mac-link-peers-title">
        <div class="mac-link-peers-heading"><div><h3 id="mac-link-peers-title">Paired Macs</h3><p>Each Mac keeps its own credentials and vault.</p></div><span class="mac-link-count">{{ peers.length }}</span></div>
        <p v-if="peers.length === 0" class="mac-link-muted">No Macs paired yet.</p>
        <div v-for="peer in peers" :key="peer.deviceId" class="mac-link-peer">
          <div class="mac-link-peer-status" :class="peer.online ? peer.route : 'offline'" aria-hidden="true" />
          <div v-if="editingDeviceId !== peer.deviceId" class="mac-link-peer-name"><strong>{{ peer.name }}</strong><small>{{ peer.online ? `${ peer.route === 'direct' ? 'Direct · Tailscale' : peer.route === 'cloud' ? 'Cloud' : 'Offline' } · ${ peer.rttMs === undefined ? 'Online' : `${ peer.rttMs } ms` }` : `Last seen ${ lastSeen(peer.lastSeenAt) }` }}</small></div>
          <input v-else v-model="renameValue" class="mac-link-rename-input" :aria-label="`Rename ${ peer.name }`" @keyup.enter="saveRename(peer)" />
          <button type="button" class="mac-link-button" :disabled="busy" @click="editingDeviceId === peer.deviceId ? saveRename(peer) : beginRename(peer)">{{ editingDeviceId === peer.deviceId ? 'Save' : 'Rename' }}</button>
          <button type="button" class="mac-link-button danger" :disabled="busy" :aria-label="`Revoke ${ peer.name }`" @click="revoke(peer)">Revoke</button>
        </div>
      </div>
    </div>
  </PrefCard>
</template>

<style scoped>
.mac-link-pairing { display: grid; gap: 14px; padding: 14px 18px; color: var(--text-primary); }
.mac-link-pairing :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.mac-link-intro { margin: 0; color: var(--text-secondary); font-size: 12px; line-height: 1.45; }
.mac-link-columns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.mac-link-side { display: grid; align-content: start; gap: 8px; min-width: 0; }
.mac-link-address-fields { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr); gap: 8px; }
.mac-link-field { display: grid; gap: 5px; min-width: 0; }
.mac-link-side-heading, .mac-link-peers-heading { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.mac-link-side-heading h3, .mac-link-peers-heading h3 { margin: 0; font-size: 13px; font-weight: 600; }
.mac-link-side-heading p, .mac-link-peers-heading p { margin: 2px 0 0; color: var(--text-secondary); font-size: 12px; }
.mac-link-guidance { margin: 0; padding: 9px 10px; border: 1px solid var(--border-default); border-radius: 8px; background: var(--bg-surface); color: var(--text-secondary); font-size: 12px; line-height: 1.45; }
.mac-link-label { color: var(--text-secondary); font-size: 12px; }
.mac-link-select, .mac-link-code-entry input, .mac-link-rename-input { min-width: 0; height: 38px; padding: 0 10px; border: 1px solid var(--border-strong); border-radius: 8px; background: var(--bg-input); color: var(--text-primary); font: 13px var(--font-body); }
.mac-link-code-entry { display: flex; gap: 6px; }
.mac-link-code-entry input { flex: 1; min-width: 0; height: 44px; font: 500 20px var(--font-mono); letter-spacing: .1em; text-transform: uppercase; }
.mac-link-code-entry input:focus, .mac-link-select:focus, .mac-link-rename-input:focus { outline: 2px solid var(--accent); outline-offset: 2px; }
.mac-link-code-entry input[aria-invalid='true'] { border-color: var(--status-error); }
.mac-link-code { font: 500 28px var(--font-mono); letter-spacing: .08em; font-variant-numeric: tabular-nums; }
.mac-link-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.mac-link-button { min-height: 30px; padding: 0 11px; border: 1px solid var(--border-strong); border-radius: 7px; background: var(--bg-page); color: var(--text-primary); font: 500 12px var(--font-body); cursor: pointer; }
.mac-link-button:hover:not(:disabled) { background: var(--bg-surface); }
.mac-link-button:disabled { opacity: .45; cursor: not-allowed; }
.mac-link-button.primary { border-color: var(--accent); background: var(--accent); color: var(--text-on-accent); }
.mac-link-button.primary:hover:not(:disabled) { background: var(--accent-primary-hover); }
.mac-link-button.danger { color: var(--text-error); border-color: color-mix(in srgb, var(--status-error) 45%, transparent); }
.mac-link-pill { flex: none; padding: 3px 9px; border-radius: 999px; font-size: 11px; font-weight: 600; }
.mac-link-pill.ok { background: var(--bg-success); color: var(--text-success); }
.mac-link-pill.warn { background: var(--bg-warning); color: var(--text-warning); }
.mac-link-muted { margin: 0; color: var(--text-secondary); font-size: 12px; }
.mac-link-numeric { font-variant-numeric: tabular-nums; }
.mac-link-peers { display: grid; gap: 8px; padding-top: 12px; border-top: 1px solid var(--border-default); }
.mac-link-count { padding: 3px 9px; border-radius: 999px; background: var(--bg-surface-alt); color: var(--text-secondary); font-size: 11px; font-weight: 600; }
.mac-link-peer { display: flex; align-items: center; gap: 9px; min-width: 0; padding: 8px 10px; border: 1px solid var(--border-default); border-radius: 8px; }
.mac-link-peer-status { width: 7px; height: 7px; flex: none; border-radius: 50%; background: var(--status-success); }
.mac-link-peer-status.cloud { background: var(--status-warning); }
.mac-link-peer-status.offline { background: var(--border-strong); }
.mac-link-peer-name { display: grid; gap: 2px; flex: 1; min-width: 0; }
.mac-link-peer-name strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; }
.mac-link-peer-name small { color: var(--text-secondary); font-size: 11px; }
.mac-link-rename-input { flex: 1; height: 30px; }
.mac-link-message { margin: 0; padding: 8px 10px; border-radius: 8px; font-size: 12px; }
.mac-link-message.error { background: var(--bg-error); color: var(--text-error); }
.mac-link-message.success { background: var(--bg-success); color: var(--text-success); }
@media (max-width: 760px) { .mac-link-columns { grid-template-columns: 1fr; } .mac-link-address-fields { grid-template-columns: 1fr; } }
</style>

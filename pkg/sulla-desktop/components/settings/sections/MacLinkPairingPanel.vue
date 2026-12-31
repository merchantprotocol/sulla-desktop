<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import PrefCard from '../PrefCard.vue';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import {
  MacLinkPeersClient,
  type MacLinkAccessStatus,
  type MacLinkDiscovery,
  type MacLinkKeyMismatch,
  type MacLinkPairCode,
  type MacLinkPeer,
  type MacLinkPendingPeer,
  type MacLinkPairResult,
} from '@pkg/pages/chat/services/MacLinkPeersClient';

type OutgoingAccessRequest = {
  deviceId: string;
  hostName: string;
  hostFingerprint: string;
  ownFingerprint: string;
  state: MacLinkAccessStatus['state'];
  message?: string;
};

const client = new MacLinkPeersClient(ipcRenderer as unknown as ConstructorParameters<typeof MacLinkPeersClient>[0]);
const discovery = ref<MacLinkDiscovery>();
const peers = ref<MacLinkPeer[]>([]);
const pendingPeers = ref<MacLinkPendingPeer[]>([]);
const ownFingerprint = ref<string | null>(null);
const keyMismatches = ref<MacLinkKeyMismatch[]>([]);
const outgoingRequest = ref<OutgoingAccessRequest>();
const selectedAddress = ref('');
const joinCode = ref('');
const pairCode = ref<MacLinkPairCode>();
const displayedPairCode = computed(() => {
  const code = pairCode.value?.code.replace(/[-\s]/g, '').toUpperCase() ?? '';
  return code.length === 8 ? `${ code.slice(0, 4) }-${ code.slice(4) }` : pairCode.value?.code ?? '';
});
const busy = ref(false);
const errorText = ref('');
const notice = ref('');
const now = ref(Date.now());
const editingDeviceId = ref('');
const renameValue = ref('');
let unsubscribe: (() => void) | undefined;
const accessUnsubscribers: (() => void)[] = [];
let timer: ReturnType<typeof setInterval> | undefined;

const nearbyTargets = computed(() => discovery.value?.macs.filter(mac => !mac.deviceId || !peers.value.some(peer => peer.deviceId === mac.deviceId)) ?? []);
const safePendingPeers = computed(() => pendingPeers.value.filter(peer => !keyMismatches.value.some(event => event.deviceId === peer.deviceId)));
const ownAccountPeers = computed(() => peers.value.filter(peer => !peer.isOtherAccount));
const otherAccountPeers = computed(() => peers.value.filter(peer => peer.isOtherAccount));
const tailnetGuidance = computed(() => {
  switch (discovery.value?.tailscale) {
    case 'not-installed': return 'Tailscale discovery is unavailable. You can still pair over your local network with a .local name or LAN IP.';
    case 'not-running': return 'Tailnet discovery is unavailable while Tailscale is stopped. You can still enter a device address below.';
    case 'logged-out': return 'Tailnet discovery is unavailable while Tailscale is signed out. You can still enter a device address below.';
    case 'ok': return 'Tailnet discovery is available. You can also enter a device address directly.';
    default: return 'Checking for devices on your tailnet… You can enter a device address directly.';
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
    const [nextDiscovery, nextPeers, nextPendingPeers, nextFingerprint] = await Promise.all([
      client.discover(), client.peers(), client.pendingPeers(), client.ownFingerprint(),
    ]);
    discovery.value = nextDiscovery;
    peers.value = nextPeers;
    pendingPeers.value = nextPendingPeers;
    ownFingerprint.value = nextFingerprint;
    if (!selectedAddress.value) {
      selectedAddress.value = nearbyTargets.value.find(mac => mac.online)?.dnsName ?? '';
    }
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
  }
}

function onPendingAdded(peer: MacLinkPendingPeer): void {
  if (keyMismatches.value.some(event => event.deviceId === peer.deviceId)) return;
  if (!pendingPeers.value.some(current => current.deviceId === peer.deviceId)) pendingPeers.value = [...pendingPeers.value, peer];
}

function onKeyMismatch(event: MacLinkKeyMismatch): void {
  pendingPeers.value = pendingPeers.value.filter(peer => peer.deviceId !== event.deviceId);
  if (!keyMismatches.value.some(current => current.deviceId === event.deviceId)) keyMismatches.value = [...keyMismatches.value, event];
  if (outgoingRequest.value?.deviceId === event.deviceId) {
    outgoingRequest.value = { ...outgoingRequest.value, state: 'error', message: 'The device presented a different key. The request was refused.' };
  }
}

function onAccessStatus(event: MacLinkAccessStatus): void {
  const current = outgoingRequest.value;
  if (!current || current.deviceId !== event.deviceId) return;
  outgoingRequest.value = { ...current, state: event.state, ...(event.message ? { message: event.message } : {}) };
  if (event.state === 'accepted') notice.value = `The request was accepted by ${ current.hostName }.`;
  if (event.state === 'rejected') errorText.value = `${ current.hostName } rejected the request.`;
  if (event.state === 'expired') errorText.value = `The request to ${ current.hostName } expired.`;
  if (event.state === 'accepted') void refresh();
}

async function requestNearbyMac(): Promise<void> {
  const address = selectedAddress.value.trim();
  if (!address) {
    errorText.value = 'Choose a nearby device or enter its .local name or private LAN address.';
    return;
  }
  if (outgoingRequest.value?.state === 'pending') {
    errorText.value = `A request to ${ outgoingRequest.value.hostName } is already waiting.`;
    return;
  }
  const selectedMac = discovery.value?.macs.find(mac => mac.dnsName === address);
  const hostName = selectedMac?.name || address.split('://').pop()?.split('/')[0] || address;
  busy.value = true;
  errorText.value = '';
  notice.value = '';
  try {
    const own = await client.ownFingerprint();
    if (!own) throw new Error('This device fingerprint is unavailable, so it cannot request access.');
    const result = await client.requestAccess(address, hostName);
    if (!result.ok) throw new Error(result.message || 'The device access request did not finish.');
    outgoingRequest.value = {
      deviceId: result.deviceId,
      hostName,
      hostFingerprint: result.fingerprint,
      ownFingerprint: own,
      state: 'pending',
    };
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
  }
}

async function acceptPending(peer: MacLinkPendingPeer): Promise<void> {
  if (!ownFingerprint.value || keyMismatches.value.some(event => event.deviceId === peer.deviceId)) return;
  busy.value = true;
  errorText.value = '';
  try {
    const result = await client.acceptPending(peer.deviceId);
    if (!result.ok) {
      errorText.value = result.reason === 'key-mismatch'
        ? 'This device presented a different key. Do not accept it.'
        : 'This request is no longer pending. Refresh the device list.';
      return;
    }
    pendingPeers.value = pendingPeers.value.filter(item => item.deviceId !== peer.deviceId);
    notice.value = `${ peer.displayName } can now use this device.`;
    await refresh();
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
  }
}

async function rejectPending(peer: MacLinkPendingPeer): Promise<void> {
  busy.value = true;
  errorText.value = '';
  try {
    const result = await client.rejectPending(peer.deviceId);
    if (!result.ok) {
      errorText.value = 'This request is no longer pending. Refresh the device list.';
      return;
    }
    pendingPeers.value = pendingPeers.value.filter(item => item.deviceId !== peer.deviceId);
    notice.value = `The request from ${ peer.displayName } was rejected.`;
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
  }
}

function showPairError(result: Extract<MacLinkPairResult, { ok: false }>): string {
  const messages: Record<typeof result.reason, string> = {
    'bad-code': 'That code doesn’t match. Check the other device and try again.',
    expired: 'That code expired. Ask the other device to show a new one.',
    'different-login': 'The tailnet provider reports a different owner or a tagged node. Choose a user-owned peer or pair over the home LAN.',
    unreachable: 'That device isn’t reachable. Check that Sulla is open on it and both devices are on the same network or tailnet.',
    'tailscale-missing': 'Pairing couldn’t reach that device. Check that Sulla is open and both devices are on the same network or tailnet.',
    locked: 'Too many wrong codes. Ask the other device to show a new code.',
    'already-paired': 'These devices are already paired.',
    error: result.message || 'Pairing didn’t finish. Check both devices and try again.',
  };
  return messages[result.reason];
}

async function joinMac(): Promise<void> {
  errorText.value = '';
  notice.value = '';
  const address = selectedAddress.value.trim();
  const code = joinCode.value.replace(/[-\s]/g, '').toUpperCase();
  if (!address) {
    errorText.value = 'Choose a discovered device or enter its address.';
    return;
  }
  if (!/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{8}$/.test(code)) {
    errorText.value = 'Enter the 8-character Crockford code shown on that device.';
    return;
  }
  busy.value = true;
  try {
    const result = await client.joinPair(address, code);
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
  try { await navigator.clipboard.writeText(displayedPairCode.value); notice.value = 'Pairing code copied.'; }
  catch { errorText.value = 'Could not copy the pairing code.'; }
}

function beginRename(peer: MacLinkPeer): void {
  editingDeviceId.value = peer.deviceId;
  renameValue.value = peer.name;
}

async function saveRename(peer: MacLinkPeer): Promise<void> {
  const name = renameValue.value.trim();
  if (!name) { errorText.value = 'Enter a name for this device.'; return; }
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

onMounted(() => {
  unsubscribe = client.subscribe(nextPeers => { peers.value = nextPeers; });
  accessUnsubscribers.push(client.subscribePending(onPendingAdded));
  accessUnsubscribers.push(client.subscribeKeyMismatch(onKeyMismatch));
  accessUnsubscribers.push(client.subscribeAccessStatus(onAccessStatus));
  timer = setInterval(() => { now.value = Date.now(); }, 1000);
  void refresh();
});
onBeforeUnmount(() => {
  unsubscribe?.();
  accessUnsubscribers.splice(0).forEach(unsubscribeEvent => unsubscribeEvent());
  if (timer) clearInterval(timer);
});
</script>

<template>
  <PrefCard title="Pair a device">
    <div class="mac-link-pairing">
      <p class="mac-link-intro">Let another of your devices chat with this one and run agents here. Pair with a one-time code; the phone QR pairing remains in the mobile access card below.</p>
      <div class="mac-link-columns">
        <section class="mac-link-side" aria-labelledby="mac-link-show-title">
          <div class="mac-link-side-heading">
            <div><h3 id="mac-link-show-title">Show a pairing code</h3><p>On this device, show a code for the other device to enter.</p></div>
            <span class="mac-link-pill ok">Ready</span>
          </div>
          <p v-if="!pairCode" class="mac-link-guidance">{{ tailnetGuidance }}</p>
          <template v-else>
            <span class="mac-link-code" aria-label="One-time pairing code">{{ displayedPairCode }}</span>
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
            <div><h3 id="mac-link-join-title">Pair another device</h3><p>Choose a discovered device or enter its address, then enter the code it shows.</p></div>
            <button type="button" class="mac-link-button" :disabled="busy" @click="refresh">Refresh list</button>
          </div>
          <p v-if="discovery?.tailscale !== 'ok'" class="mac-link-guidance" role="status">{{ tailnetGuidance }}</p>
          <label class="mac-link-label" for="mac-link-target">Discovered devices</label>
          <div class="mac-link-target-row">
            <select id="mac-link-target" v-model="selectedAddress" class="mac-link-select" :disabled="busy || nearbyTargets.length === 0">
              <option value="">Select a device</option>
              <option v-for="mac in nearbyTargets" :key="mac.deviceId || mac.dnsName" :value="mac.dnsName" :disabled="!mac.online">
                {{ mac.name }} · {{ mac.online ? mac.dnsName : 'Offline' }}
              </option>
            </select>
            <div class="mac-link-address-field">
              <label class="mac-link-label" for="mac-link-address">Device address</label>
              <input id="mac-link-address" v-model="selectedAddress" class="mac-link-select" type="text" placeholder="imac.local or 192.168.1.12" autocomplete="off" spellcheck="false" :disabled="busy" />
            </div>
          </div>
          <small class="mac-link-muted">Accepts a tailnet name, .local name, or LAN IP.</small>
          <div class="mac-link-nearby-request">
            <button type="button" class="mac-link-button primary" :disabled="busy || !selectedAddress" @click="requestNearbyMac">{{ outgoingRequest?.state === 'pending' ? 'Request pending' : 'Ask to link nearby' }}</button>
            <small class="mac-link-muted">Cross-account access requests work on trusted local networks only.</small>
          </div>
          <div v-if="outgoingRequest" class="mac-link-access-wait" role="status">
            <strong>Asking {{ outgoingRequest.hostName }}</strong>
            <span v-if="outgoingRequest.state === 'pending'">Waiting for {{ outgoingRequest.hostName }} to accept.</span>
            <span v-else-if="outgoingRequest.state === 'accepted'">{{ outgoingRequest.hostName }} accepted the request.</span>
            <span v-else-if="outgoingRequest.state === 'rejected'">{{ outgoingRequest.hostName }} rejected the request.</span>
            <span v-else-if="outgoingRequest.state === 'expired'">The request to {{ outgoingRequest.hostName }} expired.</span>
            <span v-else>{{ outgoingRequest.message || 'The request could not be completed.' }}</span>
            <div class="mac-link-fingerprints">
              <div><small>This device's fingerprint</small><code>{{ outgoingRequest.ownFingerprint }}</code></div>
              <div><small>{{ outgoingRequest.hostName }}'s fingerprint</small><code>{{ outgoingRequest.hostFingerprint }}</code></div>
            </div>
          </div>
          <label class="mac-link-label" for="mac-link-code">Code shown on that device</label>
          <div class="mac-link-code-entry">
            <input id="mac-link-code" v-model="joinCode" maxlength="16" placeholder="XXXX-XXXX" autocomplete="off" spellcheck="false" :aria-invalid="Boolean(errorText)" @keyup.enter="joinMac" />
            <button type="button" class="mac-link-button primary" :disabled="busy" @click="joinMac">{{ busy ? 'Pairing…' : 'Pair' }}</button>
          </div>
          <p v-if="discovery?.tailscale === 'ok' && nearbyTargets.length === 0" class="mac-link-muted">No unlinked devices were found. Enter a local device address to request access directly.</p>
        </section>
      </div>

      <p v-if="errorText" class="mac-link-message error" role="alert">{{ errorText }}</p>
      <p v-if="notice" class="mac-link-message success" role="status">{{ notice }}</p>

      <section v-if="keyMismatches.length" class="mac-link-mismatch" aria-label="Device key mismatch warnings">
        <strong>Device key mismatch — request refused</strong>
        <p v-for="mismatch in keyMismatches" :key="mismatch.deviceId">{{ mismatch.displayName }} presented {{ mismatch.presentedFingerprint }}<template v-if="mismatch.expectedFingerprint">; expected {{ mismatch.expectedFingerprint }}</template>. Do not accept this device.</p>
      </section>

      <div v-if="safePendingPeers.length" class="mac-link-pending" aria-labelledby="mac-link-pending-title">
        <div class="mac-link-peers-heading"><div><h3 id="mac-link-pending-title">Requests to use this device</h3><p>Check both fingerprints before accepting.</p></div><span class="mac-link-count">{{ safePendingPeers.length }} pending</span></div>
        <div v-for="peer in safePendingPeers" :key="peer.deviceId" class="mac-link-request" role="listitem">
          <div class="mac-link-request-name"><strong>{{ peer.displayName }} wants to use this device</strong><small>Accepting grants access to this device only.</small></div>
          <div class="mac-link-fingerprints">
            <div><small>Requester's fingerprint</small><code>{{ peer.keyFingerprint }}</code></div>
            <div><small>This device's fingerprint</small><code>{{ ownFingerprint || 'Unavailable' }}</code></div>
          </div>
          <div class="mac-link-actions">
            <button type="button" class="mac-link-button" :disabled="busy" @click="rejectPending(peer)">Reject</button>
            <button type="button" class="mac-link-button primary" :disabled="busy || !ownFingerprint" @click="acceptPending(peer)">Accept</button>
          </div>
        </div>
      </div>

      <div class="mac-link-peers" aria-labelledby="mac-link-peers-title">
        <div class="mac-link-peers-heading"><div><h3 id="mac-link-peers-title">Linked devices</h3><p>Each device keeps its own credentials and vault.</p></div><span class="mac-link-count">{{ peers.length }}</span></div>
        <p v-if="peers.length === 0" class="mac-link-muted">No devices paired yet.</p>
        <template v-if="ownAccountPeers.length">
          <h4 class="mac-link-group-title">Your devices</h4>
          <div v-for="peer in ownAccountPeers" :key="peer.deviceId" class="mac-link-peer">
            <div class="mac-link-peer-status" :class="peer.online ? peer.route : 'offline'" aria-hidden="true" />
            <div v-if="editingDeviceId !== peer.deviceId" class="mac-link-peer-name">
              <strong>{{ peer.name }}</strong>
              <small :title="peer.online && peer.rttMs !== undefined ? `${ peer.route === 'direct' ? 'Direct connection' : peer.route === 'cloud' ? 'Cloud relay' : 'Offline' } · ${ peer.rttMs } ms` : undefined">{{ peer.online ? peer.route === 'direct' ? 'Direct' : peer.route === 'cloud' ? 'Cloud' : 'Offline' : `Last seen ${ lastSeen(peer.lastSeenAt) }` }}</small>
              <span class="mac-link-grants"><small v-if="peer.grants.useThisMac">Can use this device</small><small v-if="peer.grants.thisMacCanUse">This device can use it</small></span>
            </div>
            <input v-else v-model="renameValue" class="mac-link-rename-input" :aria-label="`Rename ${ peer.name }`" @keyup.enter="saveRename(peer)" />
            <button type="button" class="mac-link-button" :disabled="busy" @click="editingDeviceId === peer.deviceId ? saveRename(peer) : beginRename(peer)">{{ editingDeviceId === peer.deviceId ? 'Save' : 'Rename' }}</button>
            <button type="button" class="mac-link-button danger" :disabled="busy" :aria-label="`Revoke ${ peer.name }`" @click="revoke(peer)">Revoke</button>
          </div>
        </template>
        <template v-if="otherAccountPeers.length">
          <h4 class="mac-link-group-title">Other people's devices</h4>
          <div v-for="peer in otherAccountPeers" :key="peer.deviceId" class="mac-link-peer">
            <div class="mac-link-peer-status" :class="peer.online ? peer.route : 'offline'" aria-hidden="true" />
            <div v-if="editingDeviceId !== peer.deviceId" class="mac-link-peer-name">
              <strong>{{ peer.name }}</strong>
              <small :title="peer.online && peer.rttMs !== undefined ? `${ peer.route === 'direct' ? 'Direct connection' : peer.route === 'cloud' ? 'Cloud relay' : 'Offline' } · ${ peer.rttMs } ms` : undefined">{{ peer.online ? peer.route === 'direct' ? 'Direct' : peer.route === 'cloud' ? 'Cloud' : 'Offline' : `Last seen ${ lastSeen(peer.lastSeenAt) }` }}</small>
              <span class="mac-link-grants"><small v-if="peer.grants.useThisMac">Can use this device</small><small v-if="peer.grants.thisMacCanUse">This device can use it</small></span>
            </div>
            <input v-else v-model="renameValue" class="mac-link-rename-input" :aria-label="`Rename ${ peer.name }`" @keyup.enter="saveRename(peer)" />
            <button type="button" class="mac-link-button" :disabled="busy" @click="editingDeviceId === peer.deviceId ? saveRename(peer) : beginRename(peer)">{{ editingDeviceId === peer.deviceId ? 'Save' : 'Rename' }}</button>
            <button type="button" class="mac-link-button danger" :disabled="busy" :aria-label="`Revoke ${ peer.name }`" @click="revoke(peer)">Revoke</button>
          </div>
        </template>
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
.mac-link-side-heading, .mac-link-peers-heading { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.mac-link-side-heading h3, .mac-link-peers-heading h3 { margin: 0; font-size: 13px; font-weight: 600; }
.mac-link-side-heading p, .mac-link-peers-heading p { margin: 2px 0 0; color: var(--text-secondary); font-size: 12px; }
.mac-link-guidance { margin: 0; padding: 9px 10px; border: 1px solid var(--border-default); border-radius: 8px; background: var(--bg-surface); color: var(--text-secondary); font-size: 12px; line-height: 1.45; }
.mac-link-label { color: var(--text-secondary); font-size: 12px; }
.mac-link-select, .mac-link-code-entry input, .mac-link-rename-input { min-width: 0; height: 38px; padding: 0 10px; border: 1px solid var(--border-strong); border-radius: 8px; background: var(--bg-input); color: var(--text-primary); font: 13px var(--font-body); }
.mac-link-target-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); align-items: end; gap: 8px; }
.mac-link-address-field { display: grid; gap: 4px; min-width: 0; }
.mac-link-address-field input { width: 100%; }
.mac-link-code-entry { display: flex; gap: 6px; }
.mac-link-code-entry input { flex: 1; min-width: 0; height: 44px; font: 500 20px var(--font-mono); letter-spacing: .1em; text-transform: uppercase; }
.mac-link-code-entry input:focus, .mac-link-select:focus, .mac-link-rename-input:focus { outline: 2px solid var(--accent); outline-offset: 2px; }
.mac-link-code-entry input[aria-invalid='true'] { border-color: var(--status-error); }
.mac-link-code { font: 500 28px var(--font-mono); letter-spacing: .08em; font-variant-numeric: tabular-nums; }
.mac-link-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.mac-link-nearby-request { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.mac-link-access-wait, .mac-link-request { display: grid; gap: 8px; padding: 10px; border: 1px solid var(--border-default); border-radius: 8px; background: var(--bg-surface); }
.mac-link-access-wait > strong, .mac-link-request-name strong { font-size: 12.5px; }
.mac-link-access-wait > span, .mac-link-request-name small { color: var(--text-secondary); font-size: 11.5px; line-height: 1.4; }
.mac-link-fingerprints { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }
.mac-link-fingerprints > div { display: grid; gap: 4px; padding: 7px 8px; border-radius: 7px; background: var(--bg-page); }
.mac-link-fingerprints small { color: var(--text-secondary); font-size: 10px; }
.mac-link-fingerprints code { font: 600 15px var(--font-mono); letter-spacing: .06em; }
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
.mac-link-pending { display: grid; gap: 8px; padding-top: 12px; border-top: 1px solid var(--border-default); }
.mac-link-group-title { margin: 4px 0 0; color: var(--text-secondary); font-size: 11px; font-weight: 600; letter-spacing: .03em; text-transform: uppercase; }
.mac-link-mismatch { display: grid; gap: 5px; padding: 10px; border: 1px solid color-mix(in srgb, var(--status-error) 40%, transparent); border-radius: 8px; background: var(--bg-error); color: var(--text-error); font-size: 12px; }
.mac-link-mismatch p { margin: 0; line-height: 1.45; }
.mac-link-count { padding: 3px 9px; border-radius: 999px; background: var(--bg-surface-alt); color: var(--text-secondary); font-size: 11px; font-weight: 600; }
.mac-link-peer { display: flex; align-items: center; gap: 9px; min-width: 0; padding: 8px 10px; border: 1px solid var(--border-default); border-radius: 8px; }
.mac-link-peer-status { width: 7px; height: 7px; flex: none; border-radius: 50%; background: var(--status-success); }
.mac-link-peer-status.cloud { background: var(--status-warning); }
.mac-link-peer-status.offline { background: var(--border-strong); }
.mac-link-peer-name { display: grid; gap: 2px; flex: 1; min-width: 0; }
.mac-link-peer-name strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; }
.mac-link-peer-name small { color: var(--text-secondary); font-size: 11px; }
.mac-link-grants { display: flex; flex-wrap: wrap; gap: 4px; }
.mac-link-grants small { padding: 2px 6px; border-radius: 999px; background: var(--bg-success); color: var(--text-success); font-size: 10px; }
.mac-link-rename-input { flex: 1; height: 30px; }
.mac-link-message { margin: 0; padding: 8px 10px; border-radius: 8px; font-size: 12px; }
.mac-link-message.error { background: var(--bg-error); color: var(--text-error); }
.mac-link-message.success { background: var(--bg-success); color: var(--text-success); }
@media (max-width: 760px) { .mac-link-columns { grid-template-columns: 1fr; } }
@media (max-width: 520px) { .mac-link-fingerprints { grid-template-columns: 1fr; } }
</style>

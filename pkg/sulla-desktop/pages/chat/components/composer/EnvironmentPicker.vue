<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div ref="container" class="environment-picker" @keydown="onKeydown" @focusout="onFocusout">
    <button ref="toggle" type="button" class="environment-pill" aria-label="Choose chat environment"
      aria-haspopup="menu" :aria-expanded="open" @click="toggleMenu" @mousedown.stop>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path :d="selectedDisplay ? remoteIcon : localIcon" /></svg>
      <span class="environment-pill-name">{{ selectedDisplay?.name ?? 'This device' }}</span>
      <DeviceRouteBadge v-if="selectedRoute" :route="selectedRoute" :rtt-ms="selectedDisplay?.rttMs" />
      <span class="environment-caret" aria-hidden="true">⌄</span>
    </button>
    <div v-if="open" ref="menu" class="environment-menu" :class="{ 'align-right': alignRight }" role="menu" aria-label="Environment">
      <strong>Environment</strong>
      <button type="button" role="menuitemradio" :aria-pressed="!selected" @click="choose(undefined)">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path :d="localIcon" /></svg>
        <span class="environment-row-main"><span>This device</span><span class="environment-row-sub">{{ selfName }}</span></span>
        <small>{{ !selected ? '✓　' : '' }}Online</small>
      </button>
      <button v-for="device in displayDevices" :key="device.id" type="button" role="menuitemradio"
        :disabled="!device.online" :aria-pressed="device.id === selected?.id"
        :title="deviceTooltip(device)" @click="choose(device)">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path :d="remoteIcon" /></svg>
        <span class="environment-row-main">
          <span>{{ device.name }}</span>
          <span class="environment-row-sub">
            <template v-if="device.online && routeFor(device)">
              <i class="environment-row-dot" :class="routeFor(device)" aria-hidden="true" />{{ routeLabel(device) }}
            </template>
            <template v-else-if="!device.online">Last seen {{ lastSeen(device.lastSeenAt) }}</template>
            <template v-else>Online</template>
          </span>
        </span>
        <small>{{ device.online ? `${ device.id === selected?.id ? '✓　' : '' }Online` : 'Offline' }}</small>
      </button>
      <div class="environment-separator" />
      <button type="button" role="menuitem" class="environment-add" @click="openPairing">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" /></svg>Pair another Mac…
      </button>
      <p>{{ bound ? 'Choosing another device opens a new chat. This thread stays here.' : 'Choose where this draft will run when you send it.' }}</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import type { RemoteDevice } from '../../services/RemoteChatSession';
import { MacLinkPeersClient, type MacLinkPeer, type MacLinkRoute } from '../../services/MacLinkPeersClient';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import DeviceRouteBadge from './DeviceRouteBadge.vue';

type PickerDevice = RemoteDevice & {
  online: boolean;
  route?: MacLinkRoute;
  lastSeenAt?: string | number;
  rttMs?: number;
  source?: 'mac-link' | 'cloud';
  linkState?: 'reconnecting' | 'catching-up' | 'caught-up' | 'asleep';
};

const props = defineProps<{ selected?: RemoteDevice; devices: PickerDevice[]; bound: boolean; selfName?: string }>();
const emit = defineEmits<{ choose: [device?: PickerDevice] }>();
const open = ref(false);
const alignRight = ref(false);
const container = ref<HTMLElement>();
const menu = ref<HTMLElement>();
const toggle = ref<HTMLButtonElement>();
const peers = ref<MacLinkPeer[]>([]);
const client = new MacLinkPeersClient(ipcRenderer as unknown as ConstructorParameters<typeof MacLinkPeersClient>[0]);
const remoteIcon = 'M2 2.5h12v9H2zM8 12v2M5 14h6';
const localIcon = 'M3 3h10v8H3zM1 13h14';
const selfName = computed(() => props.selfName || 'This Mac');

const displayDevices = computed<PickerDevice[]>(() => props.devices.map(device => {
  const peer = peers.value.find(candidate => candidate.deviceId === device.id);
  if (!peer) return device;
  return { ...device, name: peer.name || device.name, online: peer.online, route: peer.route, lastSeenAt: peer.lastSeenAt, rttMs: peer.rttMs, source: 'mac-link' };
}));

const selectedDisplay = computed(() => {
  const found = displayDevices.value.find(device => device.id === props.selected?.id);
  return found ?? (props.selected ? { ...props.selected, online: false } as PickerDevice : undefined);
});

const selectedRoute = computed<MacLinkRoute | 'reconnecting' | undefined>(() => {
  const device = selectedDisplay.value;
  if (!device || device.source !== 'mac-link') return undefined;
  if (device.linkState === 'reconnecting') return 'reconnecting';
  return device.route ?? (device.online ? 'cloud' : 'offline');
});

let unsubscribe: (() => void) | undefined;
async function refreshPeers(): Promise<void> {
  try { peers.value = await client.peers(); } catch { peers.value = []; }
}

function routeFor(device: PickerDevice): MacLinkRoute | 'reconnecting' | undefined {
  if (device.source !== 'mac-link') return undefined;
  if (device.linkState === 'reconnecting') return 'reconnecting';
  return device.route ?? (device.online ? 'cloud' : 'offline');
}

function routeLabel(device: PickerDevice): string {
  const route = routeFor(device);
  if (route === 'direct') return 'Direct · Tailscale';
  if (route === 'cloud') return 'Cloud';
  if (route === 'reconnecting') return 'Reconnecting…';
  return 'Offline';
}

function deviceTooltip(device: PickerDevice): string {
  const route = routeFor(device);
  if (route === 'direct') return device.rttMs === undefined ? 'Direct over Tailscale' : `Direct over Tailscale · ${ device.rttMs } ms`;
  if (route === 'cloud') return device.rttMs === undefined ? 'Using the Cloud relay' : `Using the Cloud relay · ${ device.rttMs } ms`;
  if (!device.online) return `Offline · last seen ${ lastSeen(device.lastSeenAt) }`;
  return device.name;
}

function lastSeen(value?: string | number): string {
  if (value === undefined) return 'unknown';
  const timestamp = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(timestamp)) return 'unknown';
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return 'just now';
  const units: [number, Intl.RelativeTimeFormatUnit][] = [[31_536_000, 'year'], [2_592_000, 'month'], [86_400, 'day'], [3_600, 'hour'], [60, 'minute']];
  const [divisor, unit] = units.find(([size]) => seconds >= size) ?? [60, 'minute'];
  return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(-Math.floor(seconds / divisor), unit);
}

function close(focus = false): void {
  if (!open.value) return;
  open.value = false;
  if (focus) toggle.value?.focus();
}

function positionMenu(): void {
  if (!menu.value) return;
  menu.value.classList.remove('align-right');
  const bounds = menu.value.getBoundingClientRect();
  alignRight.value = bounds.right > window.innerWidth - 8;
}

function toggleMenu(): void {
  if (open.value) { close(); return; }
  open.value = true;
  void nextTick(positionMenu);
}

function choose(device?: PickerDevice): void {
  close(true);
  emit('choose', device);
}

function openPairing(): void {
  close(true);
  ipcRenderer.send('preferences-open', 'remote');
}

function onKeydown(event: KeyboardEvent): void {
  if (!open.value) return;
  if (event.key === 'Escape') { event.preventDefault(); close(true); return; }
  const buttons = Array.from(menu.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
  if (!buttons.length) return;
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
  let next = -1;
  if (event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % buttons.length;
  if (event.key === 'ArrowUp') next = current < 0 ? buttons.length - 1 : (current - 1 + buttons.length) % buttons.length;
  if (event.key === 'Home') next = 0;
  if (event.key === 'End') next = buttons.length - 1;
  if (next >= 0) { event.preventDefault(); buttons[next].focus(); }
}

function outside(event: MouseEvent): void {
  if (event.target instanceof Node && !container.value?.contains(event.target)) close();
}
function onFocusout(event: FocusEvent): void {
  if (event.relatedTarget instanceof Node && !container.value?.contains(event.relatedTarget)) close();
}
function resize(): void { if (open.value) positionMenu(); }

onMounted(() => {
  document.addEventListener('click', outside);
  window.addEventListener('resize', resize);
  unsubscribe = client.subscribe(nextPeers => { peers.value = nextPeers; });
  void refreshPeers();
});
onUnmounted(() => {
  document.removeEventListener('click', outside);
  window.removeEventListener('resize', resize);
  unsubscribe?.();
});
</script>

<style scoped>
.environment-picker { position: relative; flex: 0 0 auto; }
.environment-picker button { display: flex; align-items: center; gap: 7px; font: 500 12.5px var(--font-body); color: var(--text-secondary); cursor: pointer; }
.environment-picker svg { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-linejoin: round; stroke-linecap: round; }
.environment-pill { height: 34px; padding: 0 10px; border: 1px solid var(--border-default); border-radius: 17px; background: var(--bg-surface); box-shadow: var(--elev-rest); transition: background .12s ease, transform .12s ease; }
.environment-pill:hover { background: color-mix(in srgb, var(--accent) 10%, var(--bg-surface)); }
.environment-pill:active { transform: scale(.97); }
.environment-pill-name { max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-primary); }
.environment-caret { color: var(--text-muted); }
.environment-menu { position: absolute; bottom: calc(100% + 8px); left: 0; z-index: 31; width: min(255px, calc(100vw - 16px)); padding: 8px; border: 1px solid var(--border-default); border-radius: 12px; background: var(--bg-surface); box-shadow: var(--elev-float); color: var(--text-primary); transform-origin: bottom left; }
.environment-menu.align-right { left: auto; right: 0; transform-origin: bottom right; }
.environment-menu strong, .environment-menu p { display: block; margin: 6px; font-size: 12px; }
.environment-menu p { color: var(--text-muted); line-height: 1.4; }
.environment-menu button { width: 100%; min-height: 34px; padding: 6px; border: 0; border-radius: 6px; background: transparent; text-align: left; }
.environment-menu button:not(:disabled):hover, .environment-menu button[aria-pressed='true'] { background: color-mix(in srgb, var(--accent) 14%, transparent); }
.environment-menu button:disabled { opacity: .55; cursor: not-allowed; }
.environment-row-main { display: grid; flex: 1; gap: 1px; min-width: 0; }
.environment-row-main > span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-primary); }
.environment-row-sub { color: var(--text-muted); font-size: 11.5px; font-weight: 400; white-space: nowrap; }
.environment-menu small { margin-left: auto; color: var(--text-muted); white-space: nowrap; font-size: 12px; }
.environment-row-dot { display: inline-block; width: 6px; height: 6px; margin: 0 4px 1px 0; border-radius: 50%; background: var(--status-success); }
.environment-row-dot.cloud { background: var(--status-warning); }
.environment-row-dot.offline { background: var(--border-strong); }
.environment-row-dot.reconnecting { background: var(--status-warning); }
.environment-separator { height: 1px; margin: 6px 4px; background: var(--border-default); }
.environment-menu .environment-add { color: var(--text-secondary); }
.environment-picker :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>

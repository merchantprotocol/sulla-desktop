<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  Chat header: agent-origin chip on the left (when an agent launched this tab),
  click-through center spacer so scrolled messages stay unobstructed, and the
  Reporting selector + drawer toggle on the right. Full title viewing and inline
  renaming live in the tab hover card.
-->
<template>
  <header class="chat-header">
    <div class="ch-left">
      <button
        v-if="origin"
        class="ch-origin"
        type="button"
        :title="`Launched by ${origin.name} — return to launcher`"
        :aria-label="`Launched by ${origin.name} — return to launcher`"
        @click="origin.back()"
      >
        <span aria-hidden="true">↩</span>
        <span class="ch-origin-t">Launched by {{ origin.name }}</span>
      </button>
      <span
        v-if="remoteDevice"
        class="ch-remote"
        role="status"
        :aria-label="`On ${remoteDevice.name} · ${remoteRouteLabel}`"
        :title="remoteDeviceTitle"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2.5h12v9H2zM8 12v2M5 14h6" /></svg>
        <i class="ch-remote-dot" :class="remoteDevice.route" aria-hidden="true" />
        <span class="ch-remote-t">On {{ remoteDevice.name }}</span>
      </span>
    </div>

    <div class="ch-center" />

    <div
      ref="reportingGroup"
      class="ch-reporting"
      role="radiogroup"
      aria-label="Reporting"
      @keydown="onReportingKeydown"
    >
      <button
        v-for="mode in reportingModes"
        :key="mode.value"
        :data-reporting-level="mode.value"
        class="ch-reporting-option"
        type="button"
        role="radio"
        :aria-label="mode.label"
        :aria-checked="activeReportingLevel === mode.value"
        :tabindex="activeReportingLevel === mode.value ? 0 : -1"
        :title="mode.label"
        @click="reportingLevel = mode.value"
      >
        <span class="ch-reporting-label">{{ mode.label }}</span>
        <span class="ch-reporting-short" aria-hidden="true">{{ mode.shortLabel }}</span>
      </button>
    </div>
    <button
      class="ch-drawer-toggle"
      type="button"
      :aria-label="drawerOpen ? 'Close chat drawer' : 'Open chat drawer'"
      :aria-pressed="drawerOpen"
      :title="drawerOpen ? 'Close chat drawer' : 'Open chat drawer'"
      @click="emit('toggle-drawer')"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M14.5 5v14" /></svg>
    </button>
  </header>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, ref, type Ref } from 'vue';

import type { ReportingLevel } from '../../models/ReportingLevel';
import { RemoteChatDisplayStateKey } from '../../services/RemoteChatDisplayState';

withDefaults(defineProps<{ drawerOpen?: boolean }>(), { drawerOpen: false });
const emit = defineEmits<{ 'toggle-drawer': [] }>();
const reportingLevel = defineModel<ReportingLevel>('reportingLevel', { default: 'info' });
const reportingModes: Array<{ value: ReportingLevel; label: string; shortLabel: string }> = [
  { value: 'fatal', label: 'Brief', shortLabel: 'B' },
  { value: 'info', label: 'Standard', shortLabel: 'S' },
  { value: 'debug', label: 'Detailed', shortLabel: 'D' },
];
const activeReportingLevel = computed(() =>
  reportingModes.some(({ value }) => value === reportingLevel.value) ? reportingLevel.value : 'info',
);
const reportingGroup = ref<HTMLDivElement | null>(null);
/** Set when this chat is an agent's own tab: who launched it, and a way back. */
const origin = inject<Ref<{ name: string; back: () => void } | null>>('chat:agent-origin', ref(null));
const remoteChatDisplayState = inject(RemoteChatDisplayStateKey, null);
const remoteDevice = computed(() => remoteChatDisplayState?.device.value ?? null);
const remoteRouteLabel = computed(() => {
  const route = remoteDevice.value?.route;
  return route === 'direct' ? 'Direct connection'
    : route === 'cloud' ? 'Cloud relay'
      : route === 'reconnecting' ? 'Reconnecting'
        : 'Offline';
});
const remoteDeviceTitle = computed(() => {
  const device = remoteDevice.value;
  return device ? `${ remoteRouteLabel.value }${ device.rttMs === undefined ? '' : ` · ${ device.rttMs } ms` }` : '';
});

async function onReportingKeydown(event: KeyboardEvent): Promise<void> {
  const currentIndex = reportingModes.findIndex(({ value }) => value === activeReportingLevel.value);
  let nextIndex: number;

  switch (event.key) {
    case 'ArrowLeft':
      nextIndex = (currentIndex + reportingModes.length - 1) % reportingModes.length;
      break;
    case 'ArrowRight':
      nextIndex = (currentIndex + 1) % reportingModes.length;
      break;
    case 'Home':
      nextIndex = 0;
      break;
    case 'End':
      nextIndex = reportingModes.length - 1;
      break;
    default:
      return;
  }

  event.preventDefault();
  const nextLevel = reportingModes[nextIndex].value;
  reportingLevel.value = nextLevel;
  await nextTick();
  reportingGroup.value?.querySelector<HTMLButtonElement>(`[data-reporting-level="${nextLevel}"]`)?.focus();
}
</script>

<style scoped>
.chat-header {
  container: chat-header / inline-size;
  position: absolute; top: 0; left: 0; right: 0; z-index: 21;
  display: flex; align-items: center;
  /* Match the approved thread-title row; workerChart.css anchors to this 48px height. */
  box-sizing: border-box; height: 48px; padding-block: 10px;
  /* Recover space when a wide dock leaves a narrow chat pane. */
  padding-inline: clamp(6px, calc(10% - 15px), 16px);
  background: transparent;
  font-family: var(--font-body);
  pointer-events: none;
}
.ch-left { display: flex; flex: 0 1 auto; align-items: center; gap: 8px; min-width: 0; max-width: 42%; }
.ch-center { display: flex; flex: 1 1 0; min-width: 4rem; }
.ch-origin {
  pointer-events: auto;
  display: inline-flex; align-items: center; gap: 7px; min-width: 0; height: 28px; padding: 0 10px;
  border: 1px solid var(--border-default); border-radius: 999px; background: var(--bg-surface);
  color: color-mix(in srgb, var(--text-primary) 72%, var(--bg-surface)); font: 11px var(--font-mono, ui-monospace, monospace); letter-spacing: .06em; cursor: pointer;
}
.ch-origin:hover { color: var(--primary-color-text-override, var(--accent)); border-color: var(--accent); }
.ch-origin:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.ch-origin > [aria-hidden] { flex: none; }
.ch-origin-t { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ch-remote {
  pointer-events: auto;
  display: inline-flex; align-items: center; gap: 6px; min-width: 0; height: 28px; padding: 0 10px;
  border: 1px solid var(--border-default); border-radius: 999px; background: var(--bg-surface);
  color: var(--text-secondary); font-size: 11px; white-space: nowrap;
}
.ch-remote svg { width: 13px; height: 13px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
.ch-remote-t { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.ch-remote-dot { width: 6px; height: 6px; flex: none; border-radius: 50%; background: var(--border-strong); }
.ch-remote-dot.direct { background: var(--status-success); }
.ch-remote-dot.cloud { background: var(--status-warning); }
.ch-remote-dot.reconnecting { width: 9px; height: 9px; background: transparent; border: 1.5px solid var(--border-strong); border-top-color: var(--text-secondary); animation: ch-route-spin 1s linear infinite; }
@keyframes ch-route-spin { to { transform: rotate(360deg); } }
.ch-reporting {
  pointer-events: auto;
  display: flex; align-items: center; gap: 2px; min-width: 0; padding: 2px;
  flex: none; margin-left: 8px;
  border: 1px solid var(--border-default); border-radius: 9px;
  background: var(--bg-surface);
}
.ch-reporting-option {
  flex: none; min-width: 0; padding: 3px 10px; border: 0; border-radius: 7px;
  background: transparent; color: var(--text-secondary);
  font: inherit; font-size: 12px; font-weight: 500; line-height: 1.25; white-space: nowrap; cursor: pointer;
}
.ch-reporting-option:hover { color: var(--text-primary); }
.ch-reporting-option[aria-checked="true"] {
  background: var(--accent-dim); color: var(--text-primary);
}
.ch-reporting-option:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.ch-drawer-toggle {
  pointer-events: auto;
  display: grid; flex: none; place-items: center; width: 32px; height: 32px; margin-left: 6px;
  border: 1px solid var(--border-default); border-radius: 9px; background: var(--bg-surface); color: var(--text-secondary); cursor: pointer;
}
.ch-drawer-toggle:hover, .ch-drawer-toggle[aria-pressed="true"] { color: var(--text-primary); border-color: var(--accent); background: var(--accent-dim); }
.ch-drawer-toggle:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.ch-drawer-toggle svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.ch-reporting-short { display: none; }
@container chat-header (max-width: 480px) {
  .ch-reporting-option { padding-inline: 6px; min-width: 24px; }
  .ch-reporting-label { display: none; }
  .ch-reporting-short { display: inline; }
}
</style>

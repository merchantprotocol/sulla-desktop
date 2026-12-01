<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <aside
    ref="rootEl"
    class="sdk"
    :class="{ 'sdk-resizing': dragging, 'sdk-overlay': mode === 'overlay' }"
    :style="{ '--chat-drawer-width': `${width}px` }"
    aria-label="Chat drawer"
  >
    <div
      class="sdk-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize chat drawer"
      :aria-valuenow="Math.round(measuredWidth)"
      :aria-valuemin="CHAT_DRAWER_MIN_WIDTH"
      :aria-valuemax="CHAT_DRAWER_MAX_WIDTH"
      tabindex="0"
      title="Drag to resize · double-click to reset"
      @pointerdown="startDrag"
      @dblclick="emit('resize', CHAT_DRAWER_DEFAULT_WIDTH)"
      @keydown.left.prevent="resizeBy(24)"
      @keydown.right.prevent="resizeBy(-24)"
    />
    <div class="sdk-tabs" role="tablist" aria-label="Chat drawer tabs">
      <button
        v-for="tab in tabs"
        :key="tab.id"
        type="button"
        role="tab"
        class="sdk-tab"
        :class="{ 'sdk-attention': tab.id === 'for-you' && openCount > 0 }"
        :aria-selected="selectedTab === tab.id"
        @click="emit('update:tab', tab.id)"
      >
        {{ tab.label }}<span
          v-if="tab.badge"
          class="sdk-badge"
          :class="`sdk-badge-${tab.badge.tone}`"
        >{{ tab.badge.text }}</span><span
          v-else-if="tab.pulse"
          class="sdk-pulse"
          aria-label="working"
        />
      </button>
      <span class="sdk-sp" />
      <button
        type="button"
        class="sdk-close"
        title="Close the chat drawer"
        aria-label="Close the chat drawer"
        @click="emit('close')"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </div>
    <div class="sdk-panel" role="tabpanel" :aria-label="selectedTabLabel">
      <AgentLanes v-if="selectedTab === 'sulla'" @show-for-you="emit('update:tab', 'for-you')" />
      <ResultsPanel
        v-else-if="selectedTab === 'results'"
        @show-activity="emit('update:tab', 'sulla')"
      />
      <ForYouPanel v-else-if="selectedTab === 'for-you'" />
      <div v-else-if="selectedTab === 'files'" class="sdk-embed">
        <slot name="files" />
      </div>
      <ArtifactsPanel
        v-else-if="selectedTab === 'artifacts'"
        :artifacts="artifacts"
        @open="emit('open-artifact', $event)"
      />
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';

import AgentLanes from './AgentLanes.vue';
import ArtifactsPanel from './ArtifactsPanel.vue';
import ForYouPanel from './ForYouPanel.vue';
import ResultsPanel from './ResultsPanel.vue';
import { ChatDecisions } from '../../composables/useChatDecisions';
import {
  CHAT_DRAWER_DEFAULT_WIDTH,
  CHAT_DRAWER_MAX_WIDTH,
  CHAT_DRAWER_MIN_WIDTH,
  type ChatDrawerMode,
  type ChatDrawerTab,
} from '../../services/ChatDrawerState';
import { useChatController } from '../../controller/useChatController';
import type { Artifact } from '../../models/Artifact';

import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';
import { AgentTreeBuilder } from '@pkg/services/agentState/AgentTreeBuilder';

const props = defineProps<{
  selectedTab: ChatDrawerTab;
  mode: ChatDrawerMode;
  width: number;
  artifacts: readonly Artifact[];
}>();
const emit = defineEmits<{
  'update:tab': [tab: ChatDrawerTab];
  resize: [width: number];
  close: [];
  'open-artifact': [artifact: Artifact];
}>();

const controller = useChatController();
const decisionStore = ChatDecisions.useChatDecisions();
const openCount = decisionStore.openCount;
const client = inject(AGENT_STATE_CLIENT_KEY, null);
const context = inject<{ backendThreadId: Ref<string | undefined> }>(
  'chat:activity-context',
  { backendThreadId: ref(undefined) },
);
const rootEl = ref<HTMLElement | null>(null);
const measuredWidth = ref(props.width);
const dragging = ref(false);
let resizeObserver: ResizeObserver | null = null;

const working = computed(() => {
  if (!client || !context.backendThreadId.value) return false;
  const tree = new AgentTreeBuilder(client.snapshot.value.rows).forThread(context.backendThreadId.value);
  const nodes = new AgentTreeBuilder([]).flatten(tree);
  return controller.isRunning.value || nodes.some(node => ['queued', 'working'].includes(node.row.state));
});
const tabs = computed(() => [
  { id: 'sulla' as const, label: 'Sulla', pulse: working.value },
  { id: 'results' as const, label: 'Results' },
  { id: 'for-you' as const, label: 'For You', badge: openCount.value ? { text: String(openCount.value), tone: 'you' } : undefined },
  { id: 'files' as const, label: 'Files' },
  ...(props.artifacts.length ? [{ id: 'artifacts' as const, label: 'Artifacts', badge: { text: String(props.artifacts.length), tone: 'n' } }] : []),
]);
const selectedTabLabel = computed(() => tabs.value.find(tab => tab.id === props.selectedTab)?.label ?? 'Chat drawer');

watch(() => props.width, width => { measuredWidth.value = width; }, { immediate: true });
watch(() => props.artifacts.length, count => {
  if (!count && props.selectedTab === 'artifacts') emit('update:tab', 'sulla');
});

function resizeBy(delta: number): void {
  emit('resize', measuredWidth.value + delta);
}

function startDrag(event: PointerEvent): void {
  if (event.button !== 0) return;
  event.preventDefault();
  const handle = event.currentTarget as HTMLElement;
  const area = rootEl.value?.parentElement?.getBoundingClientRect();
  handle.setPointerCapture?.(event.pointerId);
  dragging.value = true;
  const move = (next: PointerEvent) => emit('resize', (area?.right ?? window.innerWidth) - next.clientX);
  const end = (next: PointerEvent) => {
    if (handle.hasPointerCapture?.(next.pointerId)) handle.releasePointerCapture(next.pointerId);
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', end);
    handle.removeEventListener('pointercancel', end);
    dragging.value = false;
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
}

onMounted(() => {
  if (typeof ResizeObserver === 'undefined' || !rootEl.value) return;
  resizeObserver = new ResizeObserver(entries => {
    measuredWidth.value = entries[0]?.contentRect.width ?? measuredWidth.value;
  });
  resizeObserver.observe(rootEl.value);
});
onBeforeUnmount(() => resizeObserver?.disconnect());
</script>

<style scoped>
.sdk {
  --sdk-ink-2: color-mix(in srgb, var(--text-primary) 78%, var(--bg-surface));
  position: absolute; top: 0; right: 0; bottom: 0; z-index: 7;
  width: var(--chat-drawer-width, 420px); min-width: 180px;
  display: flex; flex-direction: column; min-height: 0; overflow: hidden;
  border-left: 1px solid var(--border-default); background: var(--bg-surface); color: var(--text-primary); font-family: var(--font-body);
}
.sdk-overlay { top: 48px; box-shadow: -12px 0 28px color-mix(in srgb, #000 24%, transparent); }
.sdk-resize { position: absolute; top: 0; bottom: 0; left: -4px; z-index: 2; width: 8px; cursor: col-resize; touch-action: none; }
.sdk-resize::after { content: ""; position: absolute; top: 0; bottom: 0; left: 3px; width: 2px; background: transparent; transition: background-color .15s cubic-bezier(.22, 1, .36, 1); }
.sdk-resize:hover::after, .sdk-resize:focus-visible::after, .sdk-resizing .sdk-resize::after { background: var(--accent); }
.sdk-resize:focus-visible { outline: none; }
.sdk-resizing, .sdk-resizing * { user-select: none; }
.sdk-tabs { display: flex; flex: none; gap: 3px; padding: 10px 8px 0; border-bottom: 1px solid var(--border-strong); background: var(--bg-page); overflow-x: auto; }
.sdk-tab { position: relative; display: inline-flex; flex: none; align-items: center; gap: 4px; height: 34px; padding: 0 8px; border: 1px solid var(--border-strong); border-bottom: 0; border-radius: 9px 9px 0 0; background: color-mix(in srgb, var(--bg-surface) 50%, var(--bg-page)); color: var(--sdk-ink-2); font: inherit; font-size: 12.5px; white-space: nowrap; cursor: pointer; }
.sdk-tab:hover { background: var(--bg-surface); color: var(--text-primary); }
.sdk-tab[aria-selected="true"] { height: 35px; margin-bottom: -1px; background: color-mix(in srgb, var(--accent) 16%, var(--bg-surface)); color: var(--text-primary); font-weight: 700; }
.sdk-tab[aria-selected="true"]::after { content: ""; position: absolute; bottom: 1px; left: 8px; right: 8px; height: 2px; border-radius: 0 0 2px 2px; background: var(--accent); }
.sdk-tab.sdk-attention { color: var(--status-warning); border-color: color-mix(in srgb, var(--status-warning) 65%, var(--border-strong)); background: color-mix(in srgb, var(--status-warning) 9%, var(--bg-page)); }
.sdk-tab.sdk-attention::after { background: var(--status-warning); }
.sdk-tab.sdk-attention[aria-selected="true"] { background: color-mix(in srgb, var(--status-warning) 16%, var(--bg-surface)); color: var(--text-primary); }
.sdk-tab:focus-visible, .sdk-close:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.sdk-badge { display: inline-grid; place-items: center; min-width: 16px; height: 16px; padding: 0 4px; border-radius: 999px; font: 700 10.5px/1 var(--font-body); }
.sdk-badge-you { background: var(--status-warning); color: var(--bg-page); }
.sdk-badge-n { background: color-mix(in srgb, var(--text-primary) 12%, transparent); color: var(--sdk-ink-2); }
.sdk-pulse { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); animation: sdk-pulse 1.6s cubic-bezier(.22, 1, .36, 1) infinite; }
@keyframes sdk-pulse { 0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent) 55%, transparent); } 70% { box-shadow: 0 0 0 6px transparent; } 100% { box-shadow: 0 0 0 0 transparent; } }
.sdk-sp { flex: 1 1 0; min-width: 4px; }
.sdk-close { align-self: center; display: grid; place-items: center; flex: none; width: 28px; height: 28px; margin: 0 0 6px; border: 1px solid var(--border-strong); border-radius: 8px; background: none; color: var(--sdk-ink-2); cursor: pointer; }
.sdk-close:hover { color: var(--text-primary); border-color: var(--accent); }
.sdk-close svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linejoin: round; }
.sdk-panel { flex: 1; min-height: 0; overflow: auto; }
.sdk-embed { height: 100%; }
@media (prefers-reduced-motion: reduce) { .sdk-pulse { animation: none; } }
</style>

<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  The open plugin's chat_side_panel for this chat. One plugin panel at a time.
  It docks to the left of the built-in drawer (both can be open) and becomes an
  overlay when the window is too narrow, using its own ChatDrawerState instance.
  While mounted it also publishes this chat's projection to main and routes the
  plugin's navigate requests into the existing core UI.
-->
<template>
  <aside
    v-if="openPanel"
    ref="rootEl"
    class="psp"
    :class="{ 'psp-overlay': panel.layout.mode.value === 'overlay', 'psp-resizing': dragging }"
    :style="{ width: `${ panel.layout.width.value }px`, right: `${ rightOffset }px` }"
    :aria-label="openPanel.contribution.title"
    :data-plugin-id="openPanel.pluginId"
  >
    <div
      class="psp-resize"
      role="separator"
      aria-orientation="vertical"
      :aria-label="`Resize ${ openPanel.contribution.title }`"
      :aria-valuenow="Math.round(panel.layout.width.value)"
      :aria-valuemin="CHAT_DRAWER_MIN_WIDTH"
      :aria-valuemax="CHAT_DRAWER_MAX_WIDTH"
      tabindex="0"
      title="Drag to resize"
      @pointerdown="startDrag"
      @keydown.left.prevent="resizeBy(24)"
      @keydown.right.prevent="resizeBy(-24)"
    />
    <header class="psp-head">
      <span class="psp-title">{{ openPanel.contribution.title }}</span>
      <button
        type="button"
        class="psp-close"
        :title="`Close ${ openPanel.contribution.title }`"
        :aria-label="`Close ${ openPanel.contribution.title }`"
        @click="panel.close()"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </header>
    <div class="psp-body">
      <PluginHost
        v-if="threadId"
        :key="`${ openPanel.pluginId }:${ threadId }`"
        :plugin-id="openPanel.pluginId"
        view-slot="chat_side_panel"
        :entry="openPanel.contribution.entry"
        :title="openPanel.contribution.title"
        :thread-id="threadId"
        @disabled="panel.close()"
      />
      <p v-else class="psp-empty">
        This plugin opens once the chat has its first reply.
      </p>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';

import { PLUGIN_THREAD_ID_KEY, PluginPanelState } from './PluginPanelState';
import { PluginNavigationHandler, type PluginNavigateIpc } from './PluginNavigationHandler';
import { PluginThreadProjectionPublisher, type PluginProjectionIpc } from './PluginThreadProjectionPublisher';
import { AgentResultActions } from '../composables/useAgentResultActions';
import { ChatDecisions } from '../composables/useChatDecisions';
import { useChatController } from '../controller/useChatController';
import { CHAT_DRAWER_MAX_WIDTH, CHAT_DRAWER_MIN_WIDTH } from '../services/ChatDrawerState';

import PluginHost from '@pkg/components/plugins/PluginHost.vue';
import { PluginContributionStore, type PluginContributionIpc } from '@pkg/composables/plugins/PluginContributionStore';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

import type { Artifact } from '../models/Artifact';

const props = withDefaults(defineProps<{
  /** Width already taken on the left (history rail) and right (a docked built-in drawer). */
  reservedWidth?: number;
  /** Distance from the right edge: the built-in drawer or Files drawer sits there. */
  rightOffset?:   number;
}>(), { reservedWidth: 0, rightOffset: 0 });
const emit = defineEmits<{ 'open-artifact': [artifact: Artifact]; 'show-decision': [decisionId: string] }>();

const panelState = PluginPanelState.use();
if (!panelState) throw new Error('PluginSidePanel needs PluginPanelState from ChatPage');
const panel = panelState;
const controller = useChatController();
const contributions = PluginContributionStore.use(ipcRenderer as unknown as PluginContributionIpc);
const backendThreadId = inject<Ref<string | undefined>>(PLUGIN_THREAD_ID_KEY, ref(undefined));
const isActive = inject<Ref<boolean | undefined>>('chat:is-active', ref(true));
const decisions = ChatDecisions.useChatDecisions();
const resultActions = AgentResultActions.useAgentResultActions();
const threadId = computed(() => backendThreadId.value || '');
const openPanel = computed(() => {
  const id = panel.openPluginId.value;
  return id ? contributions.find(id, 'chat_side_panel') : undefined;
});

// Disabling, uninstalling or an integrity failure closes the panel at once.
watch(() => contributions.plugins.value, () => panel.closeUnless(id => contributions.find(id, 'chat_side_panel') !== undefined));

// ─── Projection: this chat's renderer-only data, pushed to main while it is on screen ───
const publisher = new PluginThreadProjectionPublisher(ipcRenderer as unknown as PluginProjectionIpc, {
  set:   (callback, ms) => setTimeout(callback, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
});
const hasChatPlugins = computed(() => contributions.forSlot('chat_side_panel').length > 0);
watch(
  () => [threadId.value, isActive.value !== false, hasChatPlugins.value, controller.messages.value, controller.artifacts.value.list] as const,
  ([thread, active, any, messages, artifacts]) => publisher.update({
    threadId: thread, localThreadId: String(controller.thread.value.id), active: active && any, messages, artifacts,
  }),
  { immediate: true },
);

// ─── Navigate: a plugin's jump lands on the real core card ───
const navigation = new PluginNavigationHandler(ipcRenderer as unknown as PluginNavigateIpc, {
  threadId:      () => backendThreadId.value,
  isActive:      () => isActive.value !== false,
  messages:      () => controller.messages.value,
  decisions:     () => decisions.decisions.value,
  artifacts:     () => controller.artifacts.value.list,
  jumpToMessage: messageId => window.dispatchEvent(new CustomEvent('chat:jump-to-message', { detail: { messageId } })),
  showDecision:  decisionId => {
    decisions.show(decisionId);
    emit('show-decision', decisionId);
  },
  openAgent:     target => resultActions.openAgent(target),
  showArtifact:  artifact => emit('open-artifact', artifact),
  openFile:      fileId => { void Promise.resolve(ipcRenderer.invoke('files-ui:open-file', { fileId })).catch(() => undefined) },
});

// ─── Layout: fit beside the chat, overlay when the window is narrow ───
const rootEl = ref<HTMLElement | null>(null);
const dragging = ref(false);
let resizeObserver: ResizeObserver | null = null;
function availableWidth(): number {
  const width = rootEl.value?.parentElement?.clientWidth ?? 0;
  return width > 0 ? Math.max(0, width - props.reservedWidth) : 0;
}
function fit(): void {
  panel.layout.fitAvailableWidth(availableWidth());
}
function resizeBy(delta: number): void {
  panel.layout.resize(panel.layout.width.value + delta, availableWidth());
}
function startDrag(event: PointerEvent): void {
  if (event.button !== 0) return;
  event.preventDefault();
  const handle = event.currentTarget as HTMLElement;
  const area = rootEl.value?.parentElement?.getBoundingClientRect();
  handle.setPointerCapture?.(event.pointerId);
  dragging.value = true;
  const move = (next: PointerEvent) => panel.layout.resize((area?.right ?? window.innerWidth) - props.rightOffset - next.clientX, availableWidth());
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
watch(() => [openPanel.value?.pluginId, props.reservedWidth] as const, ([open]) => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (!open) return;
  fit();
  const parent = rootEl.value?.parentElement;
  if (typeof ResizeObserver === 'undefined' || !parent) return;
  resizeObserver = new ResizeObserver(fit);
  resizeObserver.observe(parent);
}, { flush: 'post' });

onMounted(() => navigation.start());
onBeforeUnmount(() => {
  navigation.stop();
  publisher.dispose();
  resizeObserver?.disconnect();
});
</script>

<style scoped>
.psp {
  position: absolute; top: 0; bottom: 0; z-index: 7;
  display: flex; flex-direction: column; min-width: 180px; min-height: 0; overflow: hidden;
  border-left: 1px solid var(--border-default); background: var(--bg-surface); color: var(--text-primary); font-family: var(--font-body);
}
.psp-overlay { top: 48px; z-index: 8; box-shadow: -12px 0 28px color-mix(in srgb, #000 24%, transparent); }
.psp-resize { position: absolute; top: 0; bottom: 0; left: -4px; z-index: 2; width: 8px; cursor: col-resize; touch-action: none; }
.psp-resize::after { content: ""; position: absolute; top: 0; bottom: 0; left: 3px; width: 2px; background: transparent; transition: background-color .15s cubic-bezier(.22, 1, .36, 1); }
.psp-resize:hover::after, .psp-resize:focus-visible::after, .psp-resizing .psp-resize::after { background: var(--accent); }
.psp-resize:focus-visible { outline: none; }
.psp-resizing, .psp-resizing * { user-select: none; }
/* A guest webview swallows pointer events; keep the drag on the handle. */
.psp-resizing .psp-body { pointer-events: none; }
.psp-head { display: flex; flex: none; align-items: center; gap: 8px; height: 44px; padding: 0 8px 0 14px; border-bottom: 1px solid var(--border-strong); background: var(--bg-page); }
.psp-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; font-weight: 700; }
.psp-close { display: grid; place-items: center; flex: none; width: 28px; height: 28px; border: 1px solid var(--border-strong); border-radius: 8px; background: none; color: var(--text-secondary); cursor: pointer; }
.psp-close:hover { color: var(--text-primary); border-color: var(--accent); }
.psp-close:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.psp-close svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linejoin: round; }
.psp-body { flex: 1 1 auto; min-height: 0; }
.psp-empty { margin: 0; padding: 20px; color: var(--text-secondary); font-size: 13px; line-height: 1.5; }
</style>

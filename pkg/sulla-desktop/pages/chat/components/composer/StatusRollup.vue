<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!-- A live-only status line; the chat presenter owns scoped source data and subscription freshness. -->
<template>
  <div
    v-if="isRunActive && (displayItem || ghosts.length || (pinned && historyItems.length))"
    class="status-rollup"
    :class="{ 'is-pinned': pinned, 'is-reduced-motion': reducedMotion }"
  >
    <div v-if="ghosts.length" class="status-rollup__ghost-layer" aria-hidden="true">
      <div
        v-for="ghost in ghosts"
        :key="ghost.id"
        class="status-rollup__ghost"
        :style="{ '--rollup-dx': `${ ghost.dx }px`, '--rollup-dy': `${ ghost.dy }px`, '--rollup-duration': `${ ghost.durationMs }ms` }"
        @animationend="ghostPool.remove(ghost.id)"
      >
        <span class="status-rollup__dot" :data-role="ghost.item.role" />
        <span class="status-rollup__who">{{ ghost.item.agentName }}</span>
        <span class="status-rollup__kind">{{ ghost.item.kind || 'agent' }}</span>
        <span class="status-rollup__separator">·</span>
        <span class="status-rollup__text">{{ ghost.item.text }}</span>
      </div>
    </div>

    <button
      v-if="displayItem"
      type="button"
      class="status-rollup__line"
      :data-urgency="displayItem.urgency"
      :aria-label="`${ displayItem.agentName } · ${ displayItem.kind || 'agent' }: ${ displayItem.text }`"
      aria-haspopup="true"
      :aria-expanded="pinned"
      @click="togglePinned"
    >
      <span
        class="status-rollup__dot"
        :class="{ 'is-popping': dotPopping }"
        :data-role="displayItem.role"
        :data-urgency="displayItem.urgency"
        aria-hidden="true"
      />
      <span class="status-rollup__who">{{ displayItem.agentName }}</span>
      <span class="status-rollup__kind">{{ displayItem.kind || 'agent' }}</span>
      <span class="status-rollup__separator" aria-hidden="true">·</span>
      <span class="status-rollup__text" aria-live="polite">{{ displayItem.text }}</span>
      <span
        v-if="displayItem.urgency === 'needs-you' || displayItem.urgency === 'failed'"
        class="status-rollup__urgency"
        :data-urgency="displayItem.urgency"
        aria-hidden="true"
      >{{ displayItem.urgency === 'failed' ? '×' : '!' }}</span>
      <span class="status-rollup__pin" aria-hidden="true">{{ pinned ? '⌄' : '⌃' }}</span>
    </button>

    <Transition name="rollup-history">
      <section
        v-if="pinned && historyItems.length"
        class="status-rollup__history"
        aria-label="Recent check-ins"
      >
        <ol>
          <li v-for="item in historyItems" :key="item.key">
            <span
              class="status-rollup__marker status-rollup__marker--history"
              :data-role="item.role"
              :data-urgency="item.urgency"
              aria-hidden="true"
            >{{ item.agentName.slice(0, 1).toLocaleUpperCase() }}</span>
            <span class="status-rollup__history-who">{{ item.agentName }}</span>
            <span v-if="item.lane" class="status-rollup__history-lane">{{ item.lane }}</span>
            <span class="status-rollup__history-text">{{ item.text }}</span>
            <time :datetime="new Date(item.observedAt).toISOString()">
              {{ new Date(item.observedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) }}
            </time>
          </li>
        </ol>
      </section>
    </Transition>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { StatusRollupGhostPool } from './StatusRollupGhostPool';
import { StatusRollupQueue, type StatusRollupItem, type StatusRollupShownEvent } from './StatusRollupQueue';
import { StatusSubscriptionWindow } from './StatusSubscriptionWindow';
import { ToolStepClock } from '../transcript/ToolStepClock';

const props = defineProps<{
  /** Active chat-thread identifier; records for any other thread are ignored. */
  threadId: string;
  /** Hides and clears transient activity when neither this chat's turn nor any of its sub-agents is working. */
  active: boolean;
  /** Distinguishes a fresh turn when a stop and restart are batched between renders. */
  runEpoch: number;
  /** Check-ins already scoped by the presenter to this root and its descendants. */
  checkIns: readonly StatusRollupItem[];
  /** Retained for composer compatibility; persisted last-check-in state is intentionally never rendered. */
  rootFallback?: StatusRollupItem | null;
}>();

const emit = defineEmits<{
  shown: [payload: StatusRollupShownEvent];
  consumed: [];
  'consumer-attached': [];
  'consumer-detached': [];
}>();

/** How long a shown status stays before it floats away on its own. */
const dwellMs = 2_000;

const queue = new StatusRollupQueue();
const subscription = new StatusSubscriptionWindow();
const ghostPool = new StatusRollupGhostPool();
const activityContext = inject<{ toolStepClock?: ToolStepClock } | undefined>('chat:activity-context', undefined);
const toolStepClock = activityContext ? (activityContext.toolStepClock ??= new ToolStepClock()) : new ToolStepClock();
const currentItem = ref<StatusRollupItem | null>(null);
const activeToolStep = ref<StatusRollupItem | null>(null);
const toolStepNow = ref(toolStepClock.nowMs);
const ghosts = ghostPool.ghosts;
const historyItems = ref<readonly StatusRollupItem[]>([]);
const pinned = ref(false);
const reducedMotion = ref(false);
const mounted = ref(false);
const dotPopping = ref(false);
let activeThreadId = '';
let lastActive = props.active;
let activeRunEpoch = props.runEpoch;
let dwellTimer: number | undefined;
let dotTimer: number | undefined;
let motionQuery: MediaQueryList | undefined;

const isRunActive = computed(() => props.active);
// The tool-step clock only decorates the line already shown; it never pins an older step over newer events.
const displayItem = computed(() => {
  const item = currentItem.value;
  const step = activeToolStep.value;
  if (!item || !step || !step.correlationId || step.correlationId !== item.correlationId || step.agentId !== item.agentId) return item;
  return { ...item, text: `${ item.text } · ${ toolStepClock.durationLabel(toolStepClock.elapsed(step, toolStepNow.value)) }` };
});

const emitShown = (item: StatusRollupItem): void => {
  emit('shown', {
    key: item.key,
    agentId: item.agentId,
    threadId: item.threadId,
    role: item.role,
    kind: item.kind,
    phase: item.phase,
    correlationId: item.correlationId,
  });
};

const clearDwellTimer = (): void => {
  if (dwellTimer !== undefined) window.clearTimeout(dwellTimer);
  dwellTimer = undefined;
};

/** Lets the shown line go: it becomes an independent ghost and is forgotten. */
const releaseCurrent = (): void => {
  const shown = currentItem.value;
  clearDwellTimer();
  if (!shown) return;
  currentItem.value = null;
  queue.clearCurrent(shown.key);
  ghostPool.add(shown, reducedMotion.value);
};

const showItem = (item: StatusRollupItem): void => {
  const previous = currentItem.value;
  if (previous?.key === item.key) {
    if (previous.text !== item.text) currentItem.value = item;
    return;
  }
  if (previous) ghostPool.add(previous, reducedMotion.value);
  clearDwellTimer();
  currentItem.value = item;
  queue.markShown(item);
  if (dotTimer !== undefined) window.clearTimeout(dotTimer);
  dotPopping.value = !reducedMotion.value;
  dotTimer = window.setTimeout(() => { dotPopping.value = false; dotTimer = undefined; }, 160);
  emitShown(item);
  const shownKey = item.key;
  dwellTimer = window.setTimeout(() => {
    dwellTimer = undefined;
    if (currentItem.value?.key === shownKey) releaseCurrent();
  }, dwellMs);
};

const clearVisualState = (): void => {
  clearDwellTimer();
  if (dotTimer !== undefined && typeof window !== 'undefined') window.clearTimeout(dotTimer);
  dotTimer = undefined;
  currentItem.value = null;
  activeToolStep.value = null;
  ghostPool.clear();
  historyItems.value = [];
  dotPopping.value = false;
  pinned.value = false;
};

const syncInput = (): void => {
  const now = Date.now();
  if (activeThreadId !== props.threadId) {
    activeThreadId = props.threadId;
    toolStepClock.reset();
    queue.reset(activeThreadId);
    clearVisualState();
    if (mounted.value) subscription.open();
    else subscription.close();
  }

  if (props.active && (!lastActive || props.runEpoch !== activeRunEpoch)) {
    lastActive = true;
    activeRunEpoch = props.runEpoch;
    queue.reset(props.threadId);
    clearVisualState();
    if (mounted.value) subscription.open();
  }

  if (!props.active) {
    lastActive = false;
    // Anything that arrives while nothing is working is forgotten, never replayed by the next run.
    queue.prime(props.checkIns, props.threadId);
    if (props.checkIns.length) emit('consumed');
    queue.endRun();
    toolStepClock.reset();
    clearVisualState();
    return;
  }

  if (!mounted.value) {
    queue.prime(props.checkIns, props.threadId);
    return;
  }

  toolStepClock.observe(props.checkIns);
  const item = queue.observe(props.checkIns, props.threadId, now, subscription.liveBoundary);
  if (props.checkIns.length) emit('consumed');
  if (item) showItem(item);
  historyItems.value = queue.history;
  activeToolStep.value = toolStepClock.currentStep(props.threadId);
};

watch(activeToolStep, (step, _, onCleanup) => {
  toolStepNow.value = toolStepClock.nowMs;
  if (step) onCleanup(toolStepClock.subscribe(now => { toolStepNow.value = now; }));
}, { immediate: true });

watch(toolStepNow, () => {
  activeToolStep.value = toolStepClock.currentStep(props.threadId);
});

const togglePinned = (): void => {
  pinned.value = !pinned.value;
};

const syncReducedMotion = (event?: MediaQueryListEvent): void => {
  reducedMotion.value = event?.matches ?? motionQuery?.matches ?? false;
  if (reducedMotion.value) {
    dotPopping.value = false;
    ghostPool.reduceMotion();
  }
};

/** The root turn ended: stop its tool timers and let its line go; working sub-agents keep reporting. */
const onChatRunEnded = (event: Event): void => {
  const detail = (event as CustomEvent<{ threadId?: string }>).detail;
  if (detail?.threadId !== props.threadId) return;
  toolStepClock.endRootRun(props.threadId);
  activeToolStep.value = toolStepClock.currentStep(props.threadId);
  if (currentItem.value?.role === 'root') releaseCurrent();
};

watch(
  () => [props.threadId, props.checkIns, props.active, props.runEpoch] as const,
  syncInput,
  { deep: true, immediate: true },
);

onMounted(() => {
  mounted.value = true;
  subscription.open();
  emit('consumer-attached');
  window.addEventListener('sulla:chat-run-ended', onChatRunEnded);
  if (typeof window.matchMedia === 'function') {
    motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    syncReducedMotion();
    motionQuery.addEventListener('change', syncReducedMotion);
  }
});

onBeforeUnmount(() => {
  emit('consumer-detached');
  mounted.value = false;
  subscription.close();
  window.removeEventListener('sulla:chat-run-ended', onChatRunEnded);
  clearDwellTimer();
  if (dotTimer !== undefined) window.clearTimeout(dotTimer);
  ghostPool.clear();
  motionQuery?.removeEventListener('change', syncReducedMotion);
});
</script>

<style scoped>
.status-rollup {
  position: relative;
  min-width: 0;
  color: var(--text-primary);
  font-family: var(--font-body, inherit);
}

.status-rollup__line {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  max-width: min(470px, 100%);
  padding: 5px 10px 5px 6px;
  border: 0;
  border-radius: 999px;
  background: var(--surface-1);
  color: var(--text-primary);
  box-shadow: 0 1px 3px color-mix(in srgb, var(--text-primary) 10%, transparent);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.status-rollup__line:focus-visible {
  outline: 2px solid var(--accent-primary);
  outline-offset: 2px;
}

.status-rollup__marker {
  display: inline-grid;
  flex: none;
  place-items: center;
  width: 22px;
  aspect-ratio: 1;
  border-radius: 50%;
  background: color-mix(in srgb, var(--accent-primary) 16%, var(--surface-1));
  color: var(--primary-color-text-override, var(--accent-primary));
  font-size: 11px;
  font-weight: 650;
  line-height: 1;
}

.status-rollup__marker[data-role='root'] {
  background: var(--accent-primary);
  color: var(--text-on-accent);
}

.status-rollup__marker[data-role='manager'] {
  background: color-mix(in srgb, var(--accent-primary) 20%, var(--surface-1));
  color: var(--primary-color-text-override, var(--accent-primary));
}

.status-rollup__marker[data-role='reviewer'] {
  background: var(--surface-2);
  color: var(--text-secondary);
}

.status-rollup__marker[data-urgency='needs-you'] {
  background: var(--status-warning);
  color: var(--text-on-accent);
}

.status-rollup__marker[data-urgency='failed'] {
  background: var(--status-error);
  color: var(--text-on-accent);
}

.status-rollup__dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent-primary);
  transition: transform 160ms ease;
}

.status-rollup__dot[data-role='reviewer'] { background: var(--text-secondary); }
.status-rollup__dot[data-urgency='needs-you'] { background: var(--status-warning); }
.status-rollup__dot[data-urgency='failed'] { background: var(--status-error); }
.status-rollup__dot.is-popping { transform: scale(1.5); }

.status-rollup__who,
.status-rollup__kind,
.status-rollup__separator,
.status-rollup__urgency,
.status-rollup__pin {
  flex: none;
  white-space: nowrap;
}

.status-rollup__who {
  max-width: 110px;
  overflow: hidden;
  font-size: 12px;
  font-weight: 600;
  text-overflow: ellipsis;
}

.status-rollup__kind,
.status-rollup__separator,
.status-rollup__pin {
  color: var(--text-muted);
  font-size: 11px;
}

.status-rollup__kind {
  max-width: 56px;
  overflow: hidden;
  text-transform: lowercase;
  text-overflow: ellipsis;
}

.status-rollup__text {
  min-width: 0;
  overflow: hidden;
  font-size: 12px;
  font-weight: 400;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.status-rollup__line[data-urgency='needs-you'] .status-rollup__text,
.status-rollup__line[data-urgency='needs-you'] .status-rollup__who {
  color: var(--status-warning);
}

.status-rollup__line[data-urgency='failed'] .status-rollup__text,
.status-rollup__line[data-urgency='failed'] .status-rollup__who {
  color: var(--status-error);
}

.status-rollup__ghost-layer {
  position: absolute;
  z-index: 1;
  top: 0;
  bottom: 0;
  left: 0;
  width: min(470px, 100%);
  pointer-events: none;
}

.status-rollup__ghost {
  position: absolute;
  top: 3px;
  left: 6px;
  display: flex;
  align-items: center;
  gap: 7px;
  width: calc(100% - 12px);
  height: 22px;
  min-width: 0;
  overflow: hidden;
  line-height: 22px;
  font-size: 12px;
  white-space: nowrap;
  animation: status-rollup-ghost var(--rollup-duration) cubic-bezier(.3, .2, .2, 1) forwards;
}

.status-rollup__ghost .status-rollup__who { max-width: 105px; }

@keyframes status-rollup-ghost {
  0% { opacity: .7; transform: translate(0, 0) scale(1); }
  16% { opacity: .5; transform: translate(calc(var(--rollup-dx) * .12), -27px) scale(.99); }
  100% { opacity: 0; transform: translate(var(--rollup-dx), calc(-27px - var(--rollup-dy))) scale(.96); }
}

@keyframes status-rollup-ghost-reduced {
  from { opacity: .55; transform: none; }
  to { opacity: 0; transform: none; }
}

.status-rollup__urgency {
  margin-left: auto;
  font-size: 12px;
  font-weight: 700;
}

.status-rollup__urgency[data-urgency='needs-you'] { color: var(--status-warning); }
.status-rollup__urgency[data-urgency='failed'] { color: var(--status-error); }
.status-rollup__pin { margin-left: 1px; }

.status-rollup__history {
  position: absolute;
  z-index: 10;
  bottom: calc(100% + 8px);
  left: 0;
  width: min(430px, 100%);
  max-height: min(280px, 60vh);
  overflow: auto;
  padding: 6px;
  border-radius: 16px;
  background: var(--surface-1);
  color: var(--text-primary);
  box-shadow: 0 12px 34px color-mix(in srgb, var(--text-primary) 18%, transparent);
}

.status-rollup__history ol {
  display: grid;
  gap: 3px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.status-rollup__history li {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  padding: 5px 7px;
  border-radius: 9px;
}

.status-rollup__history li:hover { background: var(--surface-2); }
.status-rollup__marker--history { width: 19px; font-size: 10px; }
.status-rollup__history-who {
  flex: none;
  max-width: 88px;
  overflow: hidden;
  font-size: 11px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.status-rollup__history-lane {
  flex: none;
  max-width: 76px;
  overflow: hidden;
  color: var(--text-muted);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.status-rollup__history-text { flex: 1; min-width: 0; overflow: hidden; font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.status-rollup__history time { flex: none; padding-left: 4px; color: var(--text-muted); font-size: 10px; font-variant-numeric: tabular-nums; }

.rollup-history-enter-active,
.rollup-history-leave-active {
  transition: opacity 160ms ease, transform 160ms ease;
}

.rollup-history-enter-from,
.rollup-history-leave-to {
  opacity: 0;
  transform: translateY(5px);
}

.is-reduced-motion .status-rollup__ghost {
  animation-name: status-rollup-ghost-reduced;
}

.is-reduced-motion .rollup-history-enter-active,
.is-reduced-motion .rollup-history-leave-active {
  transition: opacity 160ms ease;
}

.is-reduced-motion .rollup-history-enter-from,
.is-reduced-motion .rollup-history-leave-to {
  transform: none;
}

@media (prefers-reduced-motion: reduce) {
  .status-rollup__ghost {
    animation-name: status-rollup-ghost-reduced;
    animation-duration: 260ms !important;
  }
  .rollup-history-enter-active,
  .rollup-history-leave-active { transition: opacity 160ms ease; }
  .rollup-history-enter-from,
  .rollup-history-leave-to { transform: none; }
}
</style>

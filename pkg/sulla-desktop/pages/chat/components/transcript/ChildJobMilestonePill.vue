<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  Option 1 Compact Live-Updating System Milestone Pill per top-level child job.
  Updates in place across working -> report_progress check-ins -> parked wait/countdown
  -> terminal completion summary, even when the parent LLM takes silent overheard turns.
  All text uses Vue interpolation (never v-html). Green is strictly reserved for Done.
-->
<template>
  <article
    class="mp"
    :class="[`mp-${milestone.phase}`, { 'is-open': isOpen }]"
    :data-milestone-key="milestone.key"
  >
    <button
      type="button"
      class="mp-head"
      :aria-expanded="isOpen"
      @click="toggleOpen"
    >
      <span
        class="mp-dot"
        :class="milestone.phase"
        aria-hidden="true"
      />
      <span
        class="mp-agent"
        :title="milestone.agent"
      >{{ milestone.agent }}</span>
      <span
        class="mp-chip"
        :class="milestone.phase"
      >{{ liveChip }}</span>
      <span
        class="mp-summary"
        :title="milestone.summary"
      >{{ milestone.summary }}</span>
      <span class="mp-meta">
        <span
          v-if="countdownBadge"
          class="mp-countdown"
          :class="countdownBadge.cssClass"
        >{{ countdownBadge.text }}</span>
        <svg
          class="mp-chev"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M4 6l4 4 4-4" />
        </svg>
      </span>
    </button>

    <div
      v-if="isOpen"
      class="mp-body"
    >
      <ol class="mp-timeline">
        <li
          v-for="step in milestone.steps"
          :key="step.id"
          class="mp-step"
          :class="{ 'is-current': step.current }"
        >
          <span class="mp-step-time">{{ step.timeLabel }}</span>
          <span
            class="mp-step-rail"
            aria-hidden="true"
          >
            <span
              class="mp-step-node"
              :class="milestone.phase"
            />
          </span>
          <div class="mp-step-text">
            <strong>{{ step.label }}</strong>{{ step.text }}
            <span
              v-if="stepSubtext(step)"
              class="mp-step-sub"
            >{{ stepSubtext(step) }}</span>
            <div
              v-if="step.subworkers && step.subworkers.length"
              class="mp-subworkers"
            >
              <div
                v-for="sw in step.subworkers"
                :key="sw.key"
                class="mp-subworker"
              >
                <span
                  class="mp-dot"
                  :class="sw.state"
                  aria-hidden="true"
                />
                <span
                  class="mp-subworker-name"
                  :title="sw.name"
                >{{ sw.name }}</span>
                <span
                  class="mp-subworker-step"
                  :title="sw.step"
                >{{ sw.step }}</span>
                <span
                  v-if="subworkerMeta(sw)"
                  class="mp-subworker-age"
                >{{ subworkerMeta(sw) }}</span>
              </div>
            </div>
          </div>
        </li>
      </ol>
      <div class="mp-foot">
        <span>{{ milestone.footer }}</span>
        <span
          v-if="milestone.isActive"
          class="mp-foot-actions"
        >
          <button
            type="button"
            class="mp-link-btn"
            @click="inspectInTray"
          >
            Inspect in tray
          </button>
        </span>
      </div>
    </div>
  </article>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';

import { formatCountdown, formatElapsed } from '../../messages/threadActivity';

import type { ChildJobMilestone, ChildJobMilestoneStep, ChildJobMilestoneSubworker } from './ChildJobMilestoneProjection';

const props = withDefaults(defineProps<{
  milestone:     ChildJobMilestone;
  rootThreadId?: string;
  expanded?:     boolean;
}>(), {
  rootThreadId: undefined,
  expanded:     undefined,
});

const emit = defineEmits<{
  toggle: [key: string];
}>();

const localOpen = ref(false);
const isOpen = computed(() => props.expanded !== undefined ? props.expanded : localOpen.value);
const now = ref(Date.now());
let timer: ReturnType<typeof setInterval> | null = null;

function toggleOpen(): void {
  if (props.expanded !== undefined) {
    emit('toggle', props.milestone.key);
  } else {
    localOpen.value = !localOpen.value;
  }
}

const needsTick = computed(() => {
  if (props.milestone.phase === 'working') return true;
  if (props.milestone.phase === 'waiting' && props.milestone.wakeAtMs != null) return true;
  return props.milestone.phase === 'waiting' && props.milestone.subworkers.some(sw => sw.state === 'working' || sw.wakeAtMs != null);
});

function stopTimer(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

function syncTimer(shouldTick: boolean): void {
  if (shouldTick) {
    now.value = Date.now();
    if (timer === null) {
      timer = setInterval(() => {
        now.value = Date.now();
      }, 1_000);
    }
  } else {
    stopTimer();
  }
}

watch(needsTick, syncTimer, { immediate: true });
watch(() => props.rootThreadId, () => {
  localOpen.value = false;
  stopTimer();
  if (needsTick.value) syncTimer(true);
});
onBeforeUnmount(() => { stopTimer() });

const waitCountdown = computed(() => {
  if (props.milestone.phase !== 'waiting' || props.milestone.wakeAtMs == null) return null;
  return formatCountdown(props.milestone.wakeAtMs - now.value, 'waking now…');
});

const liveChip = computed(() => {
  if (waitCountdown.value?.expired) return 'Waking';
  return props.milestone.chip;
});

const countdownBadge = computed<{ text: string; cssClass: string } | null>(() => {
  const m = props.milestone;
  if (m.phase === 'waiting') {
    if (waitCountdown.value) {
      return {
        text:     waitCountdown.value.expired ? waitCountdown.value.text : `wakes in ${ waitCountdown.value.text }`,
        cssClass: waitCountdown.value.expired ? 'waking' : 'waiting',
      };
    }
    if (m.waitingOnChildren > 0) {
      return { text: `${ m.waitingOnChildren } working`, cssClass: 'waiting' };
    }
    return null;
  }
  if (m.phase === 'working') {
    return { text: formatElapsed(Math.max(0, now.value - m.startedAtMs)), cssClass: 'working' };
  }
  if (m.phase === 'stalled') {
    return { text: formatElapsed(Math.max(0, now.value - m.startedAtMs)), cssClass: 'stalled' };
  }
  if (m.endedAtMs && m.endedAtMs >= m.startedAtMs) {
    return { text: formatElapsed(m.endedAtMs - m.startedAtMs), cssClass: m.phase };
  }
  return null;
});

function stepSubtext(step: ChildJobMilestoneStep): string {
  if (step.current && props.milestone.phase === 'waiting' && waitCountdown.value) {
    return waitCountdown.value.expired
      ? 'Timer reached 0s — waking now…'
      : `Parked via agents/wait · wakes in ${ waitCountdown.value.text }`;
  }
  if (step.current && props.milestone.phase === 'working') {
    return `Updated in place · live elapsed ${ formatElapsed(Math.max(0, now.value - props.milestone.startedAtMs)) }`;
  }
  return step.sub ?? '';
}

function subworkerMeta(sw: ChildJobMilestoneSubworker): string {
  if (sw.state === 'waiting' && sw.wakeAtMs != null) {
    const cd = formatCountdown(sw.wakeAtMs - now.value, 'waking now…');
    return cd.expired ? cd.text : `wakes in ${ cd.text }`;
  }
  if (sw.state === 'working' && sw.startedAtMs != null) {
    return formatElapsed(Math.max(0, now.value - sw.startedAtMs));
  }
  return '';
}

function inspectInTray(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('chat:open-status-tray', {
    detail: { threadId: props.rootThreadId, agentKey: props.milestone.key },
  }));
}
</script>

<style scoped>
.mp {
  --mp-ink-2: color-mix(in srgb, var(--text-primary) 78%, var(--bg-surface));
  --mp-ink-3: color-mix(in srgb, var(--text-primary) 56%, var(--bg-surface));
  --mp-wait-ink: color-mix(in srgb, var(--accent) 72%, var(--text-primary));
  --mp-wait-dot: color-mix(in srgb, var(--accent) 76%, var(--text-secondary));
  --mp-wait-chip-bg: color-mix(in srgb, var(--accent) 13%, transparent);
  --mp-wait-border: color-mix(in srgb, var(--accent) 30%, var(--border-default));

  container-type: inline-size;
  border: 1px solid var(--border-default);
  border-radius: 11px;
  background: var(--bg-page);
  overflow: hidden;
  transition: border-color 0.16s ease, box-shadow 0.16s ease;
}
.mp:hover {
  border-color: var(--border-strong, var(--border-default));
}
.mp.mp-working {
  border-color: var(--accent-border, color-mix(in srgb, var(--accent) 34%, transparent));
  background: color-mix(in srgb, var(--accent) 4.5%, var(--bg-page));
}
.mp.mp-waiting {
  border-color: var(--mp-wait-border);
  background: color-mix(in srgb, var(--mp-wait-dot) 4.5%, var(--bg-page));
}
.mp.mp-done {
  border-color: var(--border-default);
  background: var(--bg-page);
}
.mp.mp-failed,
.mp.mp-stalled {
  border-color: color-mix(in srgb, var(--status-error) 34%, var(--border-default));
  background: color-mix(in srgb, var(--status-error) 4%, var(--bg-page));
}
.mp.mp-stopped {
  border-color: var(--border-default);
  background: var(--bg-page);
}

.mp-head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 38px;
  padding: 7px 12px;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.mp-head:hover {
  background: color-mix(in srgb, var(--bg-surface) 55%, transparent);
}
.mp-head:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.mp-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: none;
}
.mp-dot.working {
  background: var(--accent);
  animation: mp-breathe 1.6s cubic-bezier(.22, 1, .36, 1) infinite;
}
.mp-dot.waiting {
  background: var(--mp-wait-dot);
  box-shadow: 0 0 0 2.5px var(--mp-wait-chip-bg);
}
/* Green is strictly reserved for Done */
.mp-dot.done {
  background: var(--status-success);
}
.mp-dot.failed,
.mp-dot.stalled {
  background: var(--status-error);
}
.mp-dot.stopped {
  background: var(--text-muted);
}

.mp-agent {
  font-weight: 650;
  color: var(--text-primary);
  flex: 0 1 auto;
  min-width: 0;
  max-width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mp-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 20px;
  padding: 0 7px;
  border-radius: 5px;
  font: 650 10.5px/1 var(--font-body, system-ui, sans-serif);
  letter-spacing: 0.04em;
  text-transform: uppercase;
  white-space: nowrap;
  flex: none;
}
.mp-chip.working {
  background: var(--accent-dim, color-mix(in srgb, var(--accent) 12%, transparent));
  color: var(--primary-color-text-override, var(--accent));
}
.mp-chip.waiting {
  background: var(--mp-wait-chip-bg);
  color: var(--mp-wait-ink);
}
.mp-chip.done {
  background: color-mix(in srgb, var(--status-success) 14%, transparent);
  color: var(--status-success);
}
.mp-chip.failed,
.mp-chip.stalled {
  background: color-mix(in srgb, var(--status-error) 14%, transparent);
  color: var(--status-error);
}
.mp-chip.stopped {
  background: color-mix(in srgb, var(--text-primary) 8%, transparent);
  color: var(--mp-ink-3);
}

.mp-summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--mp-ink-2);
  font-size: 12.5px;
}

.mp-meta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
  margin-left: auto;
}

.mp-countdown {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 8px;
  border-radius: 6px;
  font: 500 11.5px/1 var(--font-mono, ui-monospace, monospace);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.mp-countdown.working {
  color: var(--primary-color-text-override, var(--accent));
  background: var(--accent-dim, color-mix(in srgb, var(--accent) 12%, transparent));
}
.mp-countdown.waiting {
  color: var(--mp-wait-ink);
  background: var(--mp-wait-chip-bg);
}
.mp-countdown.waking {
  color: var(--primary-color-text-override, var(--accent));
  background: var(--accent-dim, color-mix(in srgb, var(--accent) 12%, transparent));
  animation: mp-soft-pulse 1.1s ease-in-out infinite;
}
.mp-countdown.done,
.mp-countdown.failed,
.mp-countdown.stalled,
.mp-countdown.stopped {
  color: var(--mp-ink-3);
  background: transparent;
  padding-right: 0;
}

.mp-chev {
  width: 14px;
  height: 14px;
  color: var(--mp-ink-3);
  flex: none;
  transition: transform 0.18s cubic-bezier(.22, 1, .36, 1);
}
.mp.is-open .mp-chev { transform: rotate(180deg); }

/* Compact stack for narrow 390px split pane */
@container (max-width: 440px) {
  .mp-head {
    flex-wrap: wrap;
    row-gap: 5px;
    padding: 8px 10px;
  }
  .mp-summary {
    order: 10;
    flex-basis: 100%;
    padding-left: 16px;
  }
  .mp-meta {
    margin-left: auto;
  }
}

/* Expanded concise milestone timeline */
.mp-body {
  border-top: 1px solid var(--border-subtle, var(--border-default));
  background: var(--bg-surface);
  padding: 10px 14px 12px;
}

.mp-timeline {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0;
}
.mp-step {
  display: grid;
  grid-template-columns: 44px 14px minmax(0, 1fr);
  gap: 8px;
  align-items: start;
  padding: 5px 0;
  font-size: 12.5px;
  line-height: 1.45;
  position: relative;
}
.mp-step-time {
  font: 11px/1.6 var(--font-mono, ui-monospace, monospace);
  color: var(--mp-ink-3);
  font-variant-numeric: tabular-nums;
}
.mp-step-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  position: relative;
  align-self: stretch;
}
.mp-step-node {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  margin-top: 6px;
  background: var(--border-strong, var(--border-default));
  flex: none;
  z-index: 1;
}
.mp-step.is-current .mp-step-node.working {
  background: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-dim, color-mix(in srgb, var(--accent) 12%, transparent));
}
.mp-step.is-current .mp-step-node.waiting {
  background: var(--mp-wait-dot);
  box-shadow: 0 0 0 3px var(--mp-wait-chip-bg);
}
.mp-step.is-current .mp-step-node.done {
  background: var(--status-success);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--status-success) 16%, transparent);
}
.mp-step.is-current .mp-step-node.failed,
.mp-step.is-current .mp-step-node.stalled {
  background: var(--status-error);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--status-error) 16%, transparent);
}
.mp-step:not(:last-child) .mp-step-rail::after {
  content: "";
  position: absolute;
  top: 14px;
  bottom: -8px;
  width: 1px;
  background: var(--border-default);
}
.mp-step-text {
  min-width: 0;
  color: var(--mp-ink-2);
  overflow-wrap: anywhere;
}
.mp-step-text strong {
  color: var(--text-primary);
  font-weight: 600;
  margin-right: 5px;
}
.mp-step-sub {
  display: block;
  margin-top: 3px;
  font-size: 12px;
  color: var(--mp-ink-3);
}

.mp-subworkers {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.mp-subworker {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px;
  border-radius: 7px;
  background: var(--bg-page);
  border: 1px solid var(--border-subtle, var(--border-default));
  font-size: 12px;
}
.mp-subworker-name {
  font-weight: 600;
  color: var(--text-primary);
  flex: 0 1 auto;
  min-width: 0;
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mp-subworker-step {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--mp-ink-2);
}
.mp-subworker-age {
  font: 11px var(--font-mono, ui-monospace, monospace);
  color: var(--mp-ink-3);
  font-variant-numeric: tabular-nums;
  flex: none;
}

.mp-foot {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle, var(--border-default));
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--mp-ink-3);
}
.mp-foot-actions {
  display: flex;
  gap: 6px;
}
.mp-link-btn {
  height: 24px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid var(--border-default);
  background: transparent;
  color: var(--text-secondary);
  font: 500 11.5px/1 var(--font-body, system-ui, sans-serif);
  cursor: pointer;
}
.mp-link-btn:hover {
  border-color: var(--accent);
  color: var(--text-primary);
}
.mp-link-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

@keyframes mp-breathe {
  0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent) 52%, transparent); }
  70% { box-shadow: 0 0 0 6px transparent; }
  100% { box-shadow: 0 0 0 0 transparent; }
}
@keyframes mp-soft-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.58; }
}
@media (prefers-reduced-motion: reduce) {
  .mp-dot.working, .mp-countdown.waking { animation: none; }
}
</style>

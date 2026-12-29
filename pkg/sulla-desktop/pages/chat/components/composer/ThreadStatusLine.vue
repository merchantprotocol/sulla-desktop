<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  Always-visible pinned live status strip docked directly above the composer
  whenever the thread is Working, Waiting, Monitoring, Quiet, Stalled, or Needs you.
  Cleanly hides in Idle while remaining mounted to sync tab-strip activity dots.
  Clicking expands the upward detail tray where each active/parked worker can be
  inspected, messaged, nudged, opened, or stopped in place.
-->
<template>
  <div
    v-if="showStrip"
    class="ta"
    :class="[`state-${statusLineActivity.state}`, { 'is-open': open && hasItems }]"
    role="region"
    aria-label="Live thread activity"
  >
    <!-- Expandable Detail Tray opens UPWARD above the strip so the strip stays anchored to the composer -->
    <div
      v-if="open && hasItems"
      :id="trayId"
      class="ta-tray"
      role="region"
      aria-label="Activity in this thread"
    >
      <div class="ta-trayhead">
        <span>In this thread</span>
        <span
          v-if="traySub"
          class="ta-trayhead-sub"
        >{{ traySub }}</span>
        <span class="ta-sp" />
        <button
          v-if="stalledRows.length > 1"
          type="button"
          class="ta-btn"
          @click="nudgeAll"
        >
          Nudge all stalled
        </button>
        <button
          type="button"
          class="ta-btn ta-close-tray"
          @click="open = false"
        >
          Done
        </button>
      </div>
      <div
        class="ta-cols"
        aria-hidden="true"
      >
        <span>State</span><span>Agent</span><span>Latest / Wait reason</span><span class="ta-r">Age</span><span class="ta-r">Actions</span>
      </div>

      <!-- Agents launched from this thread. -->
      <div
        v-for="node in agentNodes"
        :key="node.row.key"
        class="ta-item"
        :class="{ 'ta-open': expanded.has(node.row.key) }"
      >
        <div
          class="ta-head"
          role="button"
          tabindex="0"
          :aria-expanded="expanded.has(node.row.key)"
          @click="toggle(node.row.key)"
          @keydown.enter.prevent="toggle(node.row.key)"
          @keydown.space.prevent="toggle(node.row.key)"
        >
          <span
            class="ta-chip"
            :class="`ta-chip-${rowState(node.row)}`"
          ><span
            class="ta-dot"
            :class="`ta-dot-${rowState(node.row)}`"
            aria-hidden="true"
          />{{ rowChip(node.row) }}</span>
          <span
            class="ta-name"
            :class="{ 'is-child': node.depth > 0 }"
            :style="node.depth > 0 ? { paddingLeft: `${Math.min(node.depth, 3) * 12}px` } : undefined"
          >{{ node.row.label }}<small v-if="node.row.agentId">{{ node.row.agentId }}</small></span>
          <span
            class="ta-last"
            :title="rowTooltip(node.row)"
          >{{ shortShas(rowSummary(node.row)) }}<template v-if="rowCountdown(node.row)"> · <span
            class="mono-cd"
            :class="{ waking: rowCountdown(node.row)!.expired }"
          >{{ rowCountdown(node.row)!.text }}</span></template></span>
          <span class="ta-when">{{ age(Date.parse(node.row.lastActivityAt)) }}</span>
          <ThreadAgentActions
            :row="node.row"
            :stalled="rowState(node.row) === 'stalled'"
            :busy="busy.has(`m:${node.row.key}`)"
            :confirming="confirmStop === node.row.key"
            @nudge="nudge(node.row)"
            @message="startMessage(node.row.key)"
            @open="openAgent(node.row)"
            @stop="stop(node.row)"
          />
        </div>
        <div
          v-if="expanded.has(node.row.key)"
          class="ta-body"
        >
          <dl class="ta-facts">
            <template v-if="node.row.waitReason && !ProviderQuotaWaitState.hasExpired(node.row, now)">
              <dt>Wait reason</dt><dd>{{ node.row.waitReason }}</dd>
            </template>
            <template v-if="node.row.wakeAt && rowWakeFact(node.row)">
              <dt>Scheduled wake</dt><dd>{{ rowWakeFact(node.row) }}</dd>
            </template>
            <template v-if="node.row.waitingOnChildren > 0">
              <dt>Waiting on</dt><dd>{{ node.row.waitingOnChildren }} active child {{ node.row.waitingOnChildren === 1 ? 'agent' : 'agents' }}</dd>
            </template>
            <template v-if="node.row.lastCheckinSummary">
              <dt>{{ node.row.lastCheckinAt ? clock(node.row.lastCheckinAt) : 'Latest' }}</dt><dd>{{ node.row.lastCheckinSummary }}</dd>
            </template>
            <template v-if="node.row.stateReason && !ProviderQuotaWaitState.hasExpired(node.row, now)">
              <dt>Status</dt><dd>{{ node.row.stateReason }}</dd>
            </template>
            <dt>Started</dt><dd>{{ node.row.startedAt ? clock(node.row.startedAt) : 'not yet' }}</dd>
          </dl>
          <form
            v-if="node.row.canMessage"
            class="ta-msg"
            @submit.prevent="send(node.row)"
          >
            <input
              :ref="el => { if (el) inputs[node.row.key] = el as HTMLInputElement }"
              v-model="drafts[node.row.key]"
              :aria-label="`Message ${node.row.label}`"
              placeholder="Steer this agent, e.g. skip docs-only PRs"
            >
            <button
              type="submit"
              class="ta-btn ta-pri"
              :disabled="!drafts[node.row.key]?.trim() || busy.has(`m:${node.row.key}`)"
            >
              Send
            </button>
          </form>
          <p
            v-if="notice[node.row.key]"
            class="ta-notice"
            role="status"
          >
            {{ notice[node.row.key] }}
          </p>
        </div>
      </div>

      <!-- Armed Thread Heartbeat row -->
      <div
        v-if="armedHeartbeat"
        class="ta-item"
      >
        <div class="ta-head ta-static">
          <span class="ta-chip ta-chip-monitoring"><span
            class="ta-dot ta-dot-monitoring"
            aria-hidden="true"
          />{{ heartbeatCountdown?.expired ? 'Checking' : CHIP.scheduled }}</span>
          <span class="ta-name">Thread Heartbeat<small>checks every {{ armedHeartbeat.intervalMinutes }}m</small></span>
          <span class="ta-last">{{ heartbeatTrayLead }}<template v-if="heartbeatCountdown"> · <span
            class="mono-cd"
            :class="{ waking: heartbeatCountdown.expired }"
          >{{ heartbeatCountdown.text }}</span></template></span>
          <span class="ta-when">{{ armedHeartbeat.intervalMinutes }}m</span>
          <span class="ta-acts" />
        </div>
      </div>
    </div>

    <!-- Always-visible Pinned Status Strip Row -->
    <div
      class="ta-row"
      :class="`ta-row-${statusLineActivity.state}`"
    >
      <button
        type="button"
        class="ta-line"
        :class="`ta-${statusLineActivity.state}`"
        :aria-expanded="open"
        :aria-controls="trayId"
        :disabled="!hasItems"
        @click="open = !open"
      >
        <span class="ta-line-main">
          <span
            class="ta-dot"
            :class="`ta-dot-${statusLineActivity.state}`"
            aria-hidden="true"
          />
          <span class="ta-lead">{{ statusLineActivity.lead }}</span>
          <template v-if="stripDetail">
            <span
              class="ta-sep"
              aria-hidden="true"
            >·</span>
            <span
              class="ta-part"
              :title="stripDetail"
            >{{ stripDetail }}</span>
          </template>
          <span
            v-if="statusLineActivity.countdown"
            class="ta-countdown"
            :class="statusLineActivity.countdown.expired ? 'waking' : statusLineActivity.countdown.kind"
          >{{ statusLineActivity.countdown.text }}</span>
          <svg
            v-if="hasItems"
            class="ta-chev"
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
        <span
          v-if="stripStatusReport"
          class="ta-report"
        >
          <span class="ta-report-tag">Status</span>
          <span
            class="ta-report-text"
            :title="stripStatusReport"
          >{{ stripStatusReport }}</span>
        </span>
      </button>
      <slot name="end" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch, type Ref } from 'vue';

import ThreadAgentActions from './ThreadAgentActions.vue';
import { ChatDecisions } from '../../composables/useChatDecisions';
import { THREAD_AGENT_ACTIVITY_KEY } from '../../composables/useThreadAgentActivity';
import { useChatController } from '../../controller/useChatController';
import { InlineBrowserActivityMapper } from '../../messages/InlineBrowserActivityMapper';
import {
  activityAge,
  agentCountSummary,
  blockedDetail,
  deriveThreadActivity,
  formatCountdown,
  parkedActivity,
  ProviderQuotaWaitState,
  quietDetail,
  runningDetail,
  waitTarget,
  type ThreadActivityCountdown,
  type ThreadActivityHeartbeatInput,
  type ThreadActivityState,
} from '../../messages/threadActivity';
import { INLINE_BROWSER_SESSION_STORE_KEY } from '../../services/browser/InlineBrowserSessionStore';

import { windowTabStripKey } from '@pkg/composables/WindowTabStripState';
import { AgentActionController } from '@pkg/services/agentState/AgentActionController';
import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';
import { AgentTreeBuilder } from '@pkg/services/agentState/AgentTreeBuilder';
import type { ChatTabActivitySnapshot } from '@pkg/shared/ChatTabActivity';
import type { AgentStateRow } from '@pkg/shared/agentState/AgentStateSnapshot';
import type { ChatHeartbeatStatus } from '@pkg/shared/chatHeartbeat';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const NUDGE = 'Status check from the user: report your progress, or what is blocking you.';
const LIVE = new Set<AgentStateRow['state']>(['queued', 'working', 'parked', 'quiet', 'blocked']);

const controller = useChatController();
const { openCount } = ChatDecisions.useChatDecisions();
const windowTabStrip = inject(windowTabStripKey, null);
const client = inject(AGENT_STATE_CLIENT_KEY);
if (!client) throw new Error('AgentStateClient is not provided');
const actions = new AgentActionController(ipcRenderer as any, client);
const threadActivity = inject(THREAD_AGENT_ACTIVITY_KEY, null);
const context = inject<{ tabId?: string; backendThreadId: Ref<string | undefined> }>('chat:activity-context', { backendThreadId: ref(undefined) });
const inlineBrowserSessions = inject(INLINE_BROWSER_SESSION_STORE_KEY, null);
const inlineBrowserActivityMapper = new InlineBrowserActivityMapper();
const browserActivity = computed(() => {
  const rootThreadId = context.backendThreadId.value;
  return rootThreadId ? inlineBrowserActivityMapper.activity(inlineBrowserSessions?.forThread(rootThreadId) ?? []) : undefined;
});

const trayId = `ta-tray-${ typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Math.random().toString(36).slice(2, 10) }`;
const localNow = ref(Date.now());
let tickTimer: ReturnType<typeof setInterval> | null = null;
const flashTimers = new Set<ReturnType<typeof setTimeout>>();
const open = ref(false);
const expanded = reactive(new Set<string>());
const busy = reactive(new Set<string>());
const drafts = reactive<Record<string, string>>({});
const notice = reactive<Record<string, string>>({});
const inputs: Record<string, HTMLInputElement> = {};
const confirmStop = ref('');

const activityRows = computed(() => threadActivity?.projection.value.agents.map(agent => agent.row) ?? client.snapshot.value.rows);
const tree = computed(() => {
  const threadId = context.backendThreadId.value;
  const directTree = threadId ? new AgentTreeBuilder(activityRows.value).forThread(threadId) : [];
  if (directTree.length > 0 || !threadActivity || !activityRows.value.length) return directTree;
  // Promoted child-agent tabs have rows scoped by ThreadAgentActivityPresenter whose rootThreadId !== backendThreadId.
  const descendants = threadId
    ? activityRows.value.filter(row => !(row.threadId === threadId && row.rootThreadId !== threadId))
    : activityRows.value;
  const scoped = descendants.length > 0 ? descendants : activityRows.value;
  const grouped = new AgentTreeBuilder(scoped).groups().flatMap(group => group.tree);
  return grouped.length > 0 ? grouped : scoped.map(row => ({ row, children: [], depth: 0 }));
});
// Show every live descendant as a row without requiring its parent to expand.
const agentNodes = computed(() => new AgentTreeBuilder([]).flatten(tree.value).filter(node => LIVE.has(node.row.state)));
const liveRows = computed(() => agentNodes.value.map(node => node.row));
const nonDecisionMessages = computed(() =>
  controller.messages.value.filter(message => !['tool_question', 'tool_approval'].includes(message.kind)),
);

const heartbeatInput = computed<ThreadActivityHeartbeatInput | null>(() => {
  const raw = controller.heartbeat?.value as Partial<ChatHeartbeatStatus> | null | undefined;
  if (!raw) return null;
  const intervalMinutes = raw.intervalMinutes ?? null;
  if (!intervalMinutes || intervalMinutes <= 0) return null;
  const enabled = raw.enabled === undefined ? true : Boolean(raw.enabled);
  return {
    enabled,
    intervalMinutes,
    nextAt: typeof raw.nextAt === 'number' && Number.isFinite(raw.nextAt) ? raw.nextAt : null,
    paused: Boolean(raw.paused),
  };
});

const armedHeartbeat = computed(() => {
  const hb = heartbeatInput.value;
  if (!hb || !hb.enabled || hb.paused || !hb.intervalMinutes || hb.intervalMinutes <= 0) return null;
  return hb;
});

const needsLiveTick = computed(() => {
  if (controller.isRunning.value) return true;
  if (liveRows.value.some(row => row.state === 'working' || row.state === 'queued' || (row.state === 'parked' && Boolean(row.wakeAt)))) {
    return true;
  }
  return armedHeartbeat.value?.nextAt !== null && armedHeartbeat.value?.nextAt !== undefined;
});

function stopTickTimer(): void {
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

function syncTickTimer(shouldTick: boolean): void {
  if (shouldTick) {
    localNow.value = Date.now();
    if (tickTimer === null) {
      tickTimer = setInterval(() => {
        localNow.value = Date.now();
      }, 1_000);
    }
  } else {
    stopTickTimer();
  }
}

const now = computed(() => {
  if (needsLiveTick.value) return localNow.value;
  return threadActivity?.snapshotClock.value ?? localNow.value;
});

const heartbeatCountdown = computed<ThreadActivityCountdown | null>(() => {
  const hb = armedHeartbeat.value;
  if (hb?.nextAt == null) return null;
  const cd = formatCountdown(hb.nextAt - now.value, 'checking now…');
  return {
    text:    cd.expired ? cd.text : `next check in ${ cd.text }`,
    expired: cd.expired,
    kind:    'monitoring',
  };
});

const heartbeatTrayLead = computed(() => {
  const hb = armedHeartbeat.value;
  if (!hb) return '';
  if (heartbeatCountdown.value?.expired) return 'Running scheduled heartbeat check';
  return heartbeatCountdown.value ? 'Armed' : `checks in every ${ hb.intervalMinutes } min`;
});

// Requests waiting on the human are answerable cards in this chat and rows in Decide, not on this line.
const activity = computed(() => deriveThreadActivity({
  running:          controller.isRunning.value,
  messages:         nonDecisionMessages.value,
  agents:           liveRows.value,
  heartbeatMinutes: armedHeartbeat.value?.intervalMinutes ?? null,
  heartbeat:        heartbeatInput.value,
  now:              now.value,
  statusReport:     controller.statusReport?.value ?? null,
  browserActivity:  browserActivity.value,
}));
const actionStatus = computed(() => threadActivity?.actionStatus.value ?? null);
const statusLineActivity = computed(() => {
  const summary = activity.value;
  const actionsState = actionStatus.value;
  if (!actionsState?.running) return summary;
  const extraParts = [...(actionsState.label ? [actionsState.label] : []), `${ actionsState.count } actions`];
  const baseDetail = summary.detail ?? summary.parts.join(' · ');
  return {
    ...summary,
    parts:  [...summary.parts, ...extraParts],
    detail: [baseDetail, ...extraParts].filter(Boolean).join(' · '),
  };
});

const showStrip = computed(() => statusLineActivity.value.state !== 'idle');
const stripDetail = computed(() => statusLineActivity.value.detail || statusLineActivity.value.parts.join(' · '));
const stripStatusReport = computed(() => statusLineActivity.value.statusReport ?? null);
const hasItems = computed(() => agentNodes.value.length > 0 || Boolean(armedHeartbeat.value));
const stalledRows = computed(() => liveRows.value.filter(row => row.state === 'quiet' && row.canMessage));
const traySub = computed(() => {
  const summary = agentCountSummary(liveRows.value);
  if (summary && armedHeartbeat.value) return `${ summary } · heartbeat armed`;
  if (summary) return summary;
  if (armedHeartbeat.value) return '0 agents · heartbeat armed';
  return '';
});

function rowState(row: AgentStateRow): ThreadActivityState {
  if (row.state === 'quiet') return row.runtimeAlive ? 'quiet' : 'stalled';
  if (row.state === 'blocked') return 'waiting';
  if (row.state === 'parked') return parkedActivity(row, now.value).state;
  return 'working';
}
const CHIP = {
  working:    'Working',
  waiting:    'Waiting',
  monitoring: 'Monitoring',
  idle:       'Idle',
  you:        'Needs you',
  stalled:    'No progress',
  quiet:      'Quiet',
  starting:   'Starting',
  scheduled:  'Scheduled',
  blocked:    'Blocked',
} as const;

function rowCountdown(row: AgentStateRow): { text: string; expired: boolean } | null {
  if (row.state !== 'parked' || row.waitingOnChildren > 0 || !row.wakeAt) return null;
  if (ProviderQuotaWaitState.hasExpired(row, now.value)) return null;
  const wakeMs = Date.parse(row.wakeAt);
  if (!Number.isFinite(wakeMs)) return null;
  const cd = formatCountdown(wakeMs - now.value, 'waking now…');
  return { text: cd.expired ? cd.text : `wakes in ${ cd.text }`, expired: cd.expired };
}

function rowChip(row: AgentStateRow): string {
  if (row.state === 'queued') return CHIP.starting;
  const cd = rowCountdown(row);
  if (cd?.expired) return 'Waking';
  if (waitTarget(row) === 'github') return 'On GitHub';
  if (row.state === 'blocked') return CHIP.blocked;
  return CHIP[rowState(row)];
}

/** Full commit hashes swamp a one-line summary; the full text stays in the title and the expanded detail. */
function shortShas(text: string): string { return text.replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, '$1') }

function rowSummary(row: AgentStateRow): string {
  if (row.state === 'parked') {
    const parked = parkedActivity(row, now.value);
    if (parked.state === 'idle') return parked.detail;
    if (row.waitingOnChildren > 0) {
      return row.lastCheckinSummary?.trim() || parked.detail;
    }
    if (row.waitReason) return row.waitReason.trim();
    return parked.detail;
  }
  if (row.state === 'quiet') return quietDetail(row, now.value);
  if (row.state === 'blocked') return blockedDetail(row);
  const running = runningDetail(row, now.value);
  if (running) return running;
  return row.lastCheckinSummary || row.stateReason || (row.state === 'queued' ? 'starting' : 'working');
}

function rowTooltip(row: AgentStateRow): string {
  const cd = rowCountdown(row);
  const summary = rowSummary(row);
  return cd ? `${ summary } · ${ cd.text }` : summary;
}

function rowWakeFact(row: AgentStateRow): string {
  if (ProviderQuotaWaitState.hasExpired(row, now.value)) return '';
  const cd = rowCountdown(row);
  const at = row.wakeAt ? clock(row.wakeAt) : '';
  if (!cd) return at || 'scheduled';
  if (cd.expired) return 'waking now…';
  return at ? `${ cd.text } (at ${ at })` : cd.text;
}

function age(at: number): string { return Number.isFinite(at) ? activityAge(now.value - at) : '' }
function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${ d.getHours() }:${ String(d.getMinutes()).padStart(2, '0') }`;
}
function toggle(key: string): void { if (expanded.has(key)) expanded.delete(key); else expanded.add(key); }
function flash(key: string, text: string): void {
  notice[key] = text;
  const handle = setTimeout(() => {
    flashTimers.delete(handle);
    if (notice[key] === text) delete notice[key];
  }, 4000);
  flashTimers.add(handle);
}

async function message(row: AgentStateRow, text: string): Promise<boolean> {
  busy.add(`m:${ row.key }`);
  try {
    const result = await actions.message(row, text);
    flash(row.key, result.ok ? 'Sent.' : (result.stale ? 'This agent is no longer running.' : 'Could not deliver the message.'));
    return result.ok;
  } catch (error) {
    flash(row.key, error instanceof Error ? error.message : 'Could not deliver the message.');
    return false;
  } finally { busy.delete(`m:${ row.key }`) }
}
async function nudge(row: AgentStateRow): Promise<void> {
  expanded.add(row.key);
  await message(row, NUDGE);
}
async function nudgeAll(): Promise<void> { await Promise.all(stalledRows.value.map(row => nudge(row))) }
async function send(row: AgentStateRow): Promise<void> {
  const text = drafts[row.key]?.trim();
  if (text && await message(row, text)) drafts[row.key] = '';
}
async function startMessage(key: string): Promise<void> {
  expanded.add(key);
  await nextTick();
  inputs[key]?.focus();
}
async function stop(row: AgentStateRow): Promise<void> {
  if (confirmStop.value !== row.key) { confirmStop.value = row.key; return }
  confirmStop.value = '';
  try {
    const result = await actions.stop(row);
    flash(row.key, result.ok ? 'Stop requested.' : 'Already stopped.');
  } catch (error) { flash(row.key, error instanceof Error ? error.message : 'Could not stop it.') }
}
async function openAgent(row: AgentStateRow): Promise<void> {
  const opened = await ipcRenderer.invoke('agents:open-job-in-tab' as any, row.jobId, row.rootThreadId || context.backendThreadId.value, row.taskIndex).catch(() => false);
  if (!opened) flash(row.key, 'Could not open it; it may have finished.');
}

function reportTabActivity(snapshot: ChatTabActivitySnapshot): void {
  if (!context.tabId) return;
  windowTabStrip?.setSnapshot(context.tabId, snapshot);
  window.dispatchEvent(new CustomEvent('sulla:chat-activity', {
    detail: { tabId: context.tabId, ...snapshot },
  }));
}

// Include the short reason so the shell can show useful attention summaries
// even when this chat lives in its own process-per-tab renderer.
watch([
  () => openCount.value ? 'you' as const : activity.value.state === 'you' ? 'waiting' as const : activity.value.state,
  () => openCount.value
    ? `${ openCount.value } pending request${ openCount.value === 1 ? '' : 's' }`
    : (activity.value.detail || activity.value.parts.slice(0, 2).join(' · ')).slice(0, 240),
  () => activity.value.browserActivity,
], ([state, detail, browserState]) => {
  reportTabActivity({ state, detail, browserActivity: browserState });
}, { immediate: true });

watch(needsLiveTick, shouldTick => {
  syncTickTimer(shouldTick);
}, { immediate: true });

watch(() => activity.value.state, state => {
  if (state === 'idle') {
    open.value = false;
  }
});

watch(() => context.backendThreadId.value, () => {
  open.value = false;
  expanded.clear();
  confirmStop.value = '';
  stopTickTimer();
  if (needsLiveTick.value) syncTickTimer(true);
});

watch(hasItems, has => { if (!has) open.value = false; });

function clearConfirm(): void { confirmStop.value = '' }
function onOpenStatusTray(event: Event): void {
  const detail = (event as CustomEvent<{ threadId?: string; agentKey?: string }>).detail;
  if (detail?.threadId && context.backendThreadId.value && detail.threadId !== context.backendThreadId.value) return;
  if (!hasItems.value) return;
  open.value = true;
  if (detail?.agentKey) expanded.add(detail.agentKey);
}

onMounted(() => {
  window.addEventListener('click', clearConfirm);
  window.addEventListener('chat:open-status-tray', onOpenStatusTray);
});
onBeforeUnmount(() => {
  stopTickTimer();
  for (const handle of flashTimers) clearTimeout(handle);
  flashTimers.clear();
  window.removeEventListener('click', clearConfirm);
  window.removeEventListener('chat:open-status-tray', onOpenStatusTray);
  if (context.tabId) {
    reportTabActivity({ state: 'idle', detail: 'nothing running or scheduled' });
    windowTabStrip?.clearSnapshot(context.tabId);
  }
});
</script>

<style scoped src="../../styles/thread-status-line.css"></style>

<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section
    v-if="agent"
    :ref="root"
    :id="id"
    class="worker-chart__popover"
    :class="{
      'worker-chart__popover--ready': ready,
      'worker-chart__popover--hidden': pageHidden,
      'worker-chart__popover--lite': !selected,
    }"
    :style="style"
    :role="selected ? 'dialog' : 'tooltip'"
    :aria-label="selected && agent ? `${agent.name} details` : undefined"
    :tabindex="selected ? -1 : undefined"
    @mouseenter="$emit('enter')"
    @mouseleave="$emit('leave')"
    @pointerdown.stop
  >
    <header class="worker-chart__popover-head">
      <template v-if="agent">
        <WorkerChartMarker
          class="worker-chart__marker--popover"
          :state="agent.state"
          :initials="agent.initials"
          :role="agent.role ?? 'wrk'"
        />
        <div class="worker-chart__popover-title">
          <strong>{{ agent.name }}</strong>
          <span>{{ agent.lane || 'Main agent' }}</span>
        </div>
        <span class="worker-chart__state-label" :data-state="visualState">{{ stateLabel }}</span>
      </template>
    </header>

    <template v-if="selected && agent">
      <dl class="worker-chart__details">
        <dt>Model</dt><dd>{{ agent.model || 'Not reported' }}</dd>
        <dt>Task</dt><dd class="worker-chart__task" :title="agent.task || 'Not reported'">{{ agent.task || 'Not reported' }}</dd>
        <dt>Elapsed</dt><dd>{{ elapsed }}</dd>
        <dt>Last check-in</dt><dd>{{ lastCheckInTime }}</dd>
        <dd class="worker-chart__check-in">{{ agent.lastCheckIn?.text || '' }}</dd>
      </dl>
      <section class="worker-chart__tokens" aria-label="Token usage for this agent">
        <div class="worker-chart__tokens-head">
          <span>Tokens · this agent</span>
          <span class="worker-chart__tokens-cost">{{ costLabel }}</span>
        </div>
        <template v-if="hasUsage">
          <div class="worker-chart__tokens-hit"><b>{{ cacheHitLabel }}</b><span>from cache</span></div>
          <div class="worker-chart__tokens-bar" role="img" :aria-label="cacheBarLabel">
            <i v-for="part in tokenBarParts" :key="part.kind" :data-kind="part.kind" :style="{ flexBasis: `${part.percent}%` }" />
          </div>
          <dl class="worker-chart__tokens-rows">
            <template v-if="isCodex">
              <dt><i data-kind="read" />Cached input</dt><dd>{{ formatTokens(usage.cacheReadTokens) }}</dd>
              <dt><i data-kind="fresh" />Fresh input</dt><dd>{{ formatTokens(usage.freshInputTokens) }}</dd>
              <dt><i data-kind="output" />Output</dt><dd>{{ formatTokens(usage.outputTokens) }}</dd>
              <dt class="worker-chart__tokens-dim"><i data-kind="output" />Reasoning</dt><dd class="worker-chart__tokens-dim">{{ formatTokens(usage.reasoningTokens) }}</dd>
            </template>
            <template v-else>
              <dt><i data-kind="read" />{{ isMixed ? 'Cached input' : 'Cache read' }}</dt><dd>{{ formatTokens(usage.cacheReadTokens) }}</dd>
              <dt><i data-kind="write" />Cache write</dt><dd>{{ formatTokens(usage.cacheWriteTokens) }}</dd>
              <dt><i data-kind="fresh" />Fresh input</dt><dd>{{ formatTokens(usage.freshInputTokens) }}</dd>
              <dt><i data-kind="output" />Output</dt><dd>{{ formatTokens(usage.outputTokens) }}</dd>
              <template v-if="usage.reasoningTokens > 0">
                <dt class="worker-chart__tokens-dim"><i data-kind="output" />Reasoning</dt><dd class="worker-chart__tokens-dim">{{ formatTokens(usage.reasoningTokens) }}</dd>
              </template>
            </template>
          </dl>
          <div class="worker-chart__tokens-sessions">
            <span>{{ isCodex ? 'Input total' : 'Sessions' }}</span>
            <span>{{ isCodex ? formatTokens(usage.inputTokens) : `${formatTokens(usage.newSessions)} new · ${formatTokens(usage.resumedSessions)} resumed` }}</span>
          </div>
        </template>
        <div v-else class="worker-chart__tokens-empty"><b>No usage yet</b><span>0 sessions</span></div>
      </section>
      <ActivityBars :values="activityBuckets" />
      <button
        v-if="browserSessionAvailable"
        class="worker-chart__open"
        type="button"
        @click.stop="openWorkerBrowser"
      >Browser</button>
      <button v-if="agent.canOpen !== false" class="worker-chart__open" type="button" @click.stop="$emit('open', agent.id)">
        {{ openLabel }}
      </button>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import ActivityBars from './ActivityBars.vue';
import WorkerChartMarker from './WorkerChartMarker.vue';
import { WorkerChartActivityBuckets, type WorkerChartAgent, type WorkerChartState } from './workerChartModel';
import { WorkerChartTimeFormatter } from './WorkerChartTimeFormatter';
import { AGENT_THREAD_TOKEN_USAGE_CHANNEL, type AgentThreadTokenUsageSummary } from '@pkg/shared/agentThreadTokenUsage';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { INLINE_BROWSER_PANE_ACTION_KEY } from '../../services/InlineBrowserPaneAction';

const props = defineProps<{
  id: string;
  agent: WorkerChartAgent | null;
  usageThreadId?: string | null;
  selected: boolean;
  ready: boolean;
  pageHidden: boolean;
  style: Record<string, string>;
  now?: () => number;
  elapsed?: string;
  lastCheckInTime?: string;
  activityBuckets?: readonly number[];
}>();

const emit = defineEmits<{
  enter: [];
  leave: [];
  open: [agentId: string];
  'open-browser': [identity: { jobId: string; taskIndex: number }];
  'register-element': [element: HTMLElement | null];
}>();
const root = ref<HTMLElement | null>(null);
const browserPaneAction = inject(INLINE_BROWSER_PANE_ACTION_KEY, undefined);
const tokenUsage = ref<AgentThreadTokenUsageSummary | null>(null);
let usageRefreshTimer: ReturnType<typeof setInterval> | undefined;
let usageRequestVersion = 0;
const buckets = new WorkerChartActivityBuckets();
const timeFormatter = new WorkerChartTimeFormatter();
const currentNow = (): number => props.now?.() ?? Date.now();
const elapsed = computed(() => props.elapsed ?? (props.agent ? timeFormatter.elapsed(props.agent, currentNow()) : ''));
const lastCheckInTime = computed(() => props.lastCheckInTime ?? (props.agent ? timeFormatter.lastCheckIn(props.agent, currentNow()) : ''));
const activityBuckets = computed(() => props.activityBuckets ?? buckets.values(props.agent?.activity, currentNow()));
const browserSessionAvailable = computed(() => !!browserPaneAction?.sessionForWorker(props.agent?.jobId, props.agent?.taskIndex));
const emptyUsage = computed(() => ({
  threadId: props.usageThreadId ?? '', provider: null, turns: 0, inputTokens: 0, freshInputTokens: 0,
  cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0,
  estimatedCostUsd: 0, cacheHitRate: 0, newSessions: 0, resumedSessions: 0,
} satisfies AgentThreadTokenUsageSummary));
const usage = computed<AgentThreadTokenUsageSummary>(() => {
  const current = tokenUsage.value;
  return current && props.usageThreadId && current.threadId === props.usageThreadId ? current : emptyUsage.value;
});
const hasUsage = computed(() => usage.value.turns > 0);
const isCodex = computed(() => usage.value.provider === 'codex');
const isMixed = computed(() => usage.value.provider === 'mixed');
const cacheHitLabel = computed(() => `${Math.round(usage.value.cacheHitRate * 100)}%`);
const costLabel = computed(() => `${hasUsage.value ? 'est. ' : ''}${new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(usage.value.estimatedCostUsd)}`);
const tokenBarParts = computed(() => {
  const total = usage.value.inputTokens;
  if (total <= 0) return [];
  return [
    { kind: 'read', count: usage.value.cacheReadTokens },
    { kind: 'write', count: usage.value.cacheWriteTokens },
    { kind: 'fresh', count: usage.value.freshInputTokens },
  ].filter(part => part.count > 0).map(part => ({ ...part, percent: part.count / total * 100 }));
});
const cacheBarLabel = computed(() => `Cached input ${formatTokens(usage.value.cacheReadTokens)}, cache write ${formatTokens(usage.value.cacheWriteTokens)}, fresh input ${formatTokens(usage.value.freshInputTokens)}`);
const openLabel = computed(() => {
  const name = props.agent?.name.trim();
  const lane = props.agent?.lane?.trim();
  const label = name || lane || 'agent';
  return lane && name && lane !== name ? `Open ${label} · ${lane}` : `Open ${label}`;
});

function formatTokens(value: number): string {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(value);
}

function openWorkerBrowser(): void {
  const agent = props.agent;
  if (!agent?.jobId || !Number.isSafeInteger(agent.taskIndex) || (agent.taskIndex ?? -1) < 0 || !browserPaneAction) return;
  emit('open-browser', { jobId: agent.jobId, taskIndex: agent.taskIndex! });
}

function safeSummary(value: unknown, threadId: string): AgentThreadTokenUsageSummary {
  const candidate = value && typeof value === 'object' ? value as Partial<AgentThreadTokenUsageSummary> : {};
  const count = (input: unknown): number => typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 ? input : 0;
  const provider = candidate.provider === 'claude-code' || candidate.provider === 'codex' || candidate.provider === 'antigravity' || candidate.provider === 'mixed'
    ? candidate.provider : null;
  const hitRate = typeof candidate.cacheHitRate === 'number' && Number.isFinite(candidate.cacheHitRate)
    ? Math.min(1, Math.max(0, candidate.cacheHitRate)) : 0;
  return {
    threadId,
    provider,
    turns: count(candidate.turns),
    inputTokens: count(candidate.inputTokens),
    freshInputTokens: count(candidate.freshInputTokens),
    cacheReadTokens: count(candidate.cacheReadTokens),
    cacheWriteTokens: count(candidate.cacheWriteTokens),
    outputTokens: count(candidate.outputTokens),
    reasoningTokens: count(candidate.reasoningTokens),
    estimatedCostUsd: typeof candidate.estimatedCostUsd === 'number' && Number.isFinite(candidate.estimatedCostUsd) && candidate.estimatedCostUsd >= 0 ? candidate.estimatedCostUsd : 0,
    cacheHitRate: hitRate,
    newSessions: count(candidate.newSessions),
    resumedSessions: count(candidate.resumedSessions),
  };
}

async function refreshUsage(threadId: string): Promise<void> {
  const requestVersion = ++usageRequestVersion;
  try {
    const result = await ipcRenderer.invoke(AGENT_THREAD_TOKEN_USAGE_CHANNEL, threadId);
    if (requestVersion !== usageRequestVersion || !props.selected || props.usageThreadId !== threadId) return;
    tokenUsage.value = safeSummary(result, threadId);
  } catch {
    if (requestVersion === usageRequestVersion && props.selected && props.usageThreadId === threadId) {
      tokenUsage.value = emptyUsage.value;
    }
  }
}

watch(() => [props.selected, props.usageThreadId] as const, ([selected, threadId]) => {
  usageRequestVersion++;
  if (usageRefreshTimer !== undefined) clearInterval(usageRefreshTimer);
  usageRefreshTimer = undefined;
  tokenUsage.value = null;
  if (!selected || !threadId) return;
  void refreshUsage(threadId);
  usageRefreshTimer = setInterval(() => { void refreshUsage(threadId) }, 25_000);
}, { immediate: true });

const stateLabel = computed(() => {
  const state: WorkerChartState | undefined = props.agent?.state;
  if (!state) return '';
  return { working: 'Working', parked: 'Parked', idle: 'Idle', 'needs-you': 'Needs you', failed: 'Failed', done: 'Done' }[state];
});
const visualState = computed(() => {
  if (props.agent?.state === 'parked') return 'waiting';
  if (props.agent?.state === 'needs-you') return 'blocked';
  return props.agent?.state;
});

onMounted(() => emit('register-element', root.value));
onBeforeUnmount(() => {
  usageRequestVersion++;
  if (usageRefreshTimer !== undefined) clearInterval(usageRefreshTimer);
  usageRefreshTimer = undefined;
  emit('register-element', null);
});
</script>

// SPDX-License-Identifier: GPL-2.0-or-later
import { computed, getCurrentScope, onScopeDispose, readonly, ref, shallowReactive, shallowRef, watch, type ComputedRef, type InjectionKey, type Ref } from 'vue';

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';
import type { AgentTraceHistoryData } from '@pkg/agent/app/Services/AgentTraceHistory';
import { AgentStateSnapshotRevisionOrder } from '@pkg/services/agentState/AgentStateSnapshotRevisionOrder';
import type { AgentStateBaselineMarker } from '@pkg/services/agentState/AgentStateClient';
import {
  ThreadAgentActivityPresenter,
  type PresentedThreadAgent,
  type ThreadAgentActivityProjection,
} from '@pkg/services/agentState/ThreadAgentActivityPresenter';
import { BoundedThreadKeyLedger, type StatusRollupItem, type StatusRollupShownEvent } from '../components/composer/StatusRollupQueue';
import { StatusSubscriptionWindow } from '../components/composer/StatusSubscriptionWindow';
import { DetailedTraceProjection } from '../components/transcript/DetailedTraceProjection';
import type { Message } from '../models/Message';
import type { WorkerChartSnippetTick } from '../components/workerChart/WorkerChartController';
import type { WorkerChartAgent } from '../components/workerChart/workerChartModel';
import { ActivityTrail } from '../messages/sideDock';
import { ThreadAgentActivityMapper, type ThreadAgentRunningActionStatus } from './ThreadAgentActivityMapper';
import { ThreadAgentEventBuffer, ThreadAgentEventProjectionDiff, ThreadAgentHistoryCursor } from './ThreadAgentActivityEvents';
import { ThreadAgentActivitySnapshotScheduler } from './ThreadAgentActivitySnapshotScheduler';
import { TransientEventBaseline } from './TransientEventBaseline';
import { AgentEventCoalescer } from './AgentEventCoalescer';

export { ThreadAgentEventBuffer, ThreadAgentEventProjectionDiff, ThreadAgentHistoryCursor } from './ThreadAgentActivityEvents';

export interface ThreadAgentActivitySources {
  readonly snapshot: Readonly<Ref<AgentStateSnapshot>>;
  /** Wake baselines from AgentStateClient: snapshots to read as history, never as news. */
  readonly baseline?: Readonly<Ref<AgentStateBaselineMarker | null>>;
  readonly threadId: Readonly<Ref<string | undefined>>;
  readonly decisions?: Readonly<Ref<readonly DecisionRecord[]>>;
  readonly now?: () => number;
  /** This chat's own transcript (ChatController.messages): primary-agent trace rows. */
  readonly transcript?: Readonly<Ref<readonly Message[]>>;
  /** Display name of this chat's primary agent (persona name, or "Sulla"). */
  readonly primaryAgentName?: Readonly<Ref<string>>;
  /** Resolves an all-active chat group to its human-readable conversation title. */
  readonly resolveThreadTitle?: (threadId: string) => string | undefined;
  /** Existing thread-authorized trace-history IPC: full check-ins and messages sent to each task. */
  readonly traceHistory?: (parentThreadId: string, jobId: string, taskIndex: number) => Promise<AgentTraceHistoryData | null>;
}

/** Reactive view-model shared by ChatPage, the composer status line, and WorkerChart. */
export interface ThreadAgentActivity {
  readonly projection: ComputedRef<ThreadAgentActivityProjection>;
  /** One chat-scoped clock for the worker-chart popup; row views only update when their snapshot data changes. */
  readonly clock: Readonly<Ref<number>>;
  /** Shared one-second clock for row ages and rolling meter windows; it does not republish unchanged rows. */
  readonly snapshotClock: Readonly<Ref<number>>;
  /** Monotonic, per-agent blip sequences emitted from cumulative action-count deltas. */
  readonly actionBlips: Readonly<Ref<ReadonlyMap<string, number>>>;
  readonly actionStatus: ComputedRef<ThreadAgentRunningActionStatus>;
  /** Monotonic identity for each run, including rapid stop→restart transitions. */
  readonly runEpoch: Readonly<Ref<number>>;
  /** Shared cumulative action deltas so opening a surface does not reset its meter history. */
  readonly activityTrail: ActivityTrail;
  /** At most the newest live event for this chat's own transcript/sub-agent tree. */
  readonly checkIns: ComputedRef<StatusRollupItem[]>;
  /** Authorized full check-in history for each scoped task, shared with Detailed's inline trace. */
  readonly traceHistories: ComputedRef<ReadonlyMap<string, AgentTraceHistoryData>>;
  /** Starts a fresh timestamp-bounded status-line subscription. */
  attachConsumer(): void;
  /** Stops delivery and discards any transient event when the status-rollup unmounts. */
  detachConsumer(): void;
  /** Removes the transient event after the line has consumed it. */
  consumeCheckIns(): void;
  /**
   * Gates transient events while this chat has live work: its own turn or any
   * working sub-agent. `rootTurnActive` drives the worker chart's root state and
   * defaults to `active`.
   */
  setRunActive(active: boolean, rootTurnActive?: boolean): void;
  readonly chartRoot: ComputedRef<WorkerChartAgent | null>;
  /** Cross-chat projection of live or human-actionable agents. */
  readonly allActiveRoot: ComputedRef<WorkerChartAgent | null>;
  readonly allActiveCount: ComputedRef<number>;
  readonly snippetTick: Readonly<Ref<WorkerChartSnippetTick | null>>;
  /** Relays each newly shown status snippet as a sequenced chart marker tick. */
  statusItemShown(event: StatusRollupShownEvent): void;
}

export const THREAD_AGENT_ACTIVITY_KEY: InjectionKey<ThreadAgentActivity> = Symbol('ThreadAgentActivity');

export function useThreadAgentActivity(sources: ThreadAgentActivitySources): ThreadAgentActivity {
  const presenter = new ThreadAgentActivityPresenter();
  const allActivePresenter = new ThreadAgentActivityPresenter();
  const eventPresenter = new ThreadAgentActivityPresenter();
  const mapper = new ThreadAgentActivityMapper(new DetailedTraceProjection());
  const now = sources.now ?? Date.now;
  const scheduledSnapshot = shallowRef(sources.snapshot.value);
  const scheduledClock = ref(now());
  const snapshotClockValue = ref(scheduledClock.value);
  const projectionClockValue = ref(scheduledClock.value);
  const actionBlipSequences = shallowReactive(new Map<string, number>());
  const actionBlips = readonly(shallowRef<ReadonlyMap<string, number>>(actionBlipSequences));
  // History vs news for floats and blinks; one avatar change per agent per 250 ms.
  const transientBaseline = new TransientEventBaseline();
  const avatarCoalescer = new AgentEventCoalescer(now);
  const snapshotScheduler = new ThreadAgentActivitySnapshotScheduler(sources.snapshot.value, {
    publish: (snapshot, at) => {
      scheduledSnapshot.value = snapshot;
      scheduledClock.value = at;
      snapshotClockValue.value = at;
      projectionClockValue.value = at;
    },
    tick: at => {
      scheduledClock.value = at;
      snapshotClockValue.value = at;
    },
    actionBlips: agentKeys => {
      for (const key of avatarCoalescer.admitAll(agentKeys)) actionBlipSequences.set(key, (actionBlipSequences.get(key) ?? 0) + 1);
    },
  }, now);
  const clock = readonly(scheduledClock);
  const snapshotClock = readonly(snapshotClockValue);
  const activityTrail = new ActivityTrail();
  const projection = computed(() => presenter.project(
    scheduledSnapshot.value,
    sources.threadId.value,
    projectionClockValue.value,
    sources.decisions?.value ?? [],
  ));
  const allActiveProjection = computed(() => allActivePresenter.projectAllActive(
    scheduledSnapshot.value,
    projectionClockValue.value,
    sources.decisions?.value ?? [],
  ));
  const allActiveCount = computed(() => allActiveProjection.value.allActiveCount);
  const allActiveRoot = computed(() => mapper.allActiveRoot(allActiveProjection.value, sources.resolveThreadTitle));
  const actionStatus = computed(() => mapper.runningActionStatus(projection.value));
  const eventBuffer = new ThreadAgentEventBuffer();
  const eventItems = eventBuffer.items;
  const previousRows = new Map<string, PresentedThreadAgent>();
  const snapshotCheckinDiffs = new Map<string, ThreadAgentEventProjectionDiff>();
  const historyCursors = new Map<string, ThreadAgentHistoryCursor>();
  const traceHistoryData = shallowRef<ReadonlyMap<string, AgentTraceHistoryData>>(new Map());
  const traceHistories = computed(() => traceHistoryData.value);
  const historyPrimed = new Set<string>();
  const historyAvailable = new Set<string>();
  const historyPending = new Set<string>();
  const historyRefreshQueued = new Set<string>();
  const transcriptProjection = new ThreadAgentEventProjectionDiff();
  let consumerAttached = false;
  let activeThreadId: string | undefined;
  let snapshotPrimed = false;
  let transcriptPrimed = false;
  let historyTimer: ReturnType<typeof setInterval> | undefined;
  let transcriptTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingTranscript: { threadId: string; messages: readonly Message[]; agentName: string } | undefined;
  let snippetSequence = 0;
  const snippetTick = ref<WorkerChartSnippetTick | null>(null);
  const shownKeysByThread = new BoundedThreadKeyLedger();
  const subscription = new StatusSubscriptionWindow(now);

  const rememberShown = (threadId: string, key: string): void => {
    shownKeysByThread.remember(threadId, key);
  };
  const runEpoch = ref(0);
  let runActive = true;
  const chatTurnActive = ref(false);

  watch(() => [sources.threadId.value, sources.snapshot.value, sources.decisions?.value] as const, ([threadId, snapshot, decisions]) => {
    const actionableRowKeys = ThreadAgentActivityPresenter.actionableRowKeys(snapshot, now(), decisions ?? []);
    snapshotScheduler.observe(snapshot, threadId, actionableRowKeys);
  }, { immediate: true, flush: 'sync' });
  watch(() => projection.value, current => {
    activityTrail.record(current.agents.map(agent => agent.row), snapshotClockValue.value);
  }, { immediate: true, flush: 'sync' });

  const resetThread = (threadId: string | undefined): void => {
    if (activeThreadId === threadId) return;
    if (historyTimer !== undefined) clearInterval(historyTimer);
    historyTimer = undefined;
    if (transcriptTimer !== undefined) clearTimeout(transcriptTimer);
    transcriptTimer = undefined;
    pendingTranscript = undefined;
    activeThreadId = threadId;
    if (consumerAttached) subscription.open();
    else subscription.close();
    eventBuffer.clear();
    snippetTick.value = null;
    actionBlipSequences.clear();
    previousRows.clear();
    snapshotCheckinDiffs.clear();
    historyCursors.clear();
    traceHistoryData.value = new Map();
    activityTrail.clear();
    historyPrimed.clear();
    historyAvailable.clear();
    historyPending.clear();
    historyRefreshQueued.clear();
    transcriptProjection.clear();
    transientBaseline.reset();
    avatarCoalescer.clear();
    snapshotPrimed = false;
    transcriptPrimed = false;
  };

  /** `backlog` rows already existed when their source was first read; `live` rows are deltas seen since. */
  const appendTransient = (item: StatusRollupItem, delivery: 'backlog' | 'live' = 'live'): void => {
    if (!runActive || !consumerAttached || !activeThreadId || item.threadId !== activeThreadId) return;
    const fresh = delivery === 'backlog' ? subscription.acceptsBacklog(item.observedAt) : subscription.acceptsLive(item.observedAt);
    const news = delivery === 'backlog' ? transientBaseline.admitsBacklog(item.observedAt) : transientBaseline.admitsLive(item.observedAt);
    if (!fresh || !news || shownKeysByThread.has(item.threadId, item.key)) return;
    eventBuffer.append(item);
  };

  const stateEvent = (agent: PresentedThreadAgent, threadId: string, revision: string, at: number): StatusRollupItem =>
    mapper.state(agent, threadId, at, `agent-state:${threadId}:${agent.row.key}:${revision}:${agent.state}`);

  const observeSnapshot = (snapshot: AgentStateSnapshot, threadId: string): PresentedThreadAgent[] => {
    // A baseline snapshot (first real read, or the wake resync) primes state silently.
    const asBaseline = transientBaseline.covers(snapshot);
    if (asBaseline) transientBaseline.establish(snapshot, now());
    const append = (item: StatusRollupItem, delivery: 'backlog' | 'live' = 'live'): void => {
      if (!asBaseline) appendTransient(item, delivery);
    };
    const view = eventPresenter.project(snapshot, threadId, now(), sources.decisions?.value ?? []);
    const currentRows = new Map<string, PresentedThreadAgent>();
    const snapshotAt = mapper.timestamp(snapshot.generatedAt, now()) ?? now();
    const revisionKey = AgentStateSnapshotRevisionOrder.key(snapshot);

    for (const agent of view.agents) {
      const { row } = agent;
      const previous = previousRows.get(row.key);
      const tool = row.toolInFlight;
      const previousTool = previous?.row.toolInFlight;
      const checkinChanged = !previous || row.lastCheckinAt !== previous.row.lastCheckinAt || row.lastCheckinSummary !== previous.row.lastCheckinSummary;
      const toolChanged = Boolean(previousTool) !== Boolean(tool) || Boolean(previousTool && tool &&
        (previousTool.name !== tool.name || previousTool.since !== tool.since));
      const stateChanged = !previous || previous.state !== agent.state;
      const activityAt = mapper.timestamp(row.lastActivityAt) ?? mapper.timestamp(row.endedAt);
      const toolAt = mapper.timestamp(tool?.since) ?? activityAt;
      // A transition seen live happened by this snapshot, even when its producer derived it from
      // silence (quiet, lost) and never moved lastActivityAt. Source time stays for first reads only.
      const transitionAt = Math.max(activityAt ?? Number.NEGATIVE_INFINITY, snapshotAt);

      if (!snapshotPrimed || !previous) {
        if (activityAt !== null) append(stateEvent(agent, threadId, revisionKey, activityAt), 'backlog');
        if (tool?.name?.trim() && toolAt !== null) append(mapper.tool(agent, threadId, tool.name.trim(), toolAt,
          `agent-tool-start:${threadId}:${row.key}:${tool.since}:${tool.name}:${snapshot.version}`, 'started', `agent:${threadId}:${row.key}:${tool.since}:${tool.name}`), 'backlog');
      } else {
        if (stateChanged) append(stateEvent(agent, threadId, revisionKey, transitionAt));
        if (toolChanged) {
          if (previousTool?.name?.trim()) {
            append(mapper.tool(previous, threadId, previousTool.name.trim(), transitionAt,
              `agent-tool-finish:${threadId}:${row.key}:${previousTool.since}:${previousTool.name}:${snapshot.version}`,
              agent.state === 'failed' ? 'failed' : 'finished', `agent:${threadId}:${row.key}:${previousTool.since}:${previousTool.name}`));
          }
          if (tool?.name?.trim() && toolAt !== null) append(mapper.tool(agent, threadId, tool.name.trim(), toolAt,
            `agent-tool-start:${threadId}:${row.key}:${tool.since}:${tool.name}:${snapshot.version}`, 'started', `agent:${threadId}:${row.key}:${tool.since}:${tool.name}`));
        }
        if (!stateChanged && !toolChanged && !checkinChanged && row.lastActivityAt !== previous.row.lastActivityAt && activityAt !== null) {
          append(mapper.liveActivity(agent, threadId, activityAt,
            `agent-activity:${threadId}:${row.key}:${row.lastActivityAt}`));
        }
      }

      const historyKey = `${row.jobId}:${row.taskIndex}`;
      const useSnapshotCheckin = (!sources.traceHistory || !historyAvailable.has(historyKey)) &&
        row.lastCheckinAt && row.lastCheckinSummary?.trim();
      const item = useSnapshotCheckin ? mapper.snapshotCheckin(agent, threadId) : null;
      let diff = snapshotCheckinDiffs.get(row.key);
      if (!diff) { diff = new ThreadAgentEventProjectionDiff(); snapshotCheckinDiffs.set(row.key, diff); }
      const checkinDelivery = !snapshotPrimed || !previous ? 'backlog' : 'live';
      diff.diff(item ? [item] : []).forEach(event => append(event, checkinDelivery));
      currentRows.set(row.key, agent);
    }

    for (const key of snapshotCheckinDiffs.keys()) {
      if (!currentRows.has(key)) snapshotCheckinDiffs.delete(key);
    }
    previousRows.clear();
    for (const [key, agent] of currentRows) previousRows.set(key, agent);
    snapshotPrimed = true;
    return view.agents as PresentedThreadAgent[];
  };

  const historyEvents = (agent: PresentedThreadAgent, data: AgentTraceHistoryData, threadId: string): void => {
    const key = `${agent.row.jobId}:${agent.row.taskIndex}`;
    const items = mapper.history(agent, data, threadId);
    let cursor = historyCursors.get(key);
    if (!cursor) { cursor = new ThreadAgentHistoryCursor(); historyCursors.set(key, cursor); }
    const firstRead = !historyPrimed.has(key);
    if (firstRead) {
      // Everything a first read returns was already persisted: it is history for the
      // detail view, never a float, even when the agent's clock runs ahead of ours.
      cursor.prime(items);
      historyPrimed.add(key);
      return;
    }
    cursor.select(items).forEach(item => appendTransient(item));
  };

  const loadHistory = (agent: PresentedThreadAgent, threadId: string): void => {
    const load = sources.traceHistory;
    if (!load) return;
    const key = `${agent.row.jobId}:${agent.row.taskIndex}`;
    if (historyPending.has(key)) { historyRefreshQueued.add(key); return; }
    historyPending.add(key);
    void load(threadId, agent.row.jobId, agent.row.taskIndex).then(data => {
      if (activeThreadId !== threadId) return;
      if (data === null) {
        if (traceHistoryData.value.has(key)) {
          const histories = new Map(traceHistoryData.value);
          histories.delete(key);
          traceHistoryData.value = histories;
        }
        const latest = eventPresenter.project(sources.snapshot.value, threadId, now(), sources.decisions?.value ?? [])
          .agents.find(candidate => `${candidate.row.jobId}:${candidate.row.taskIndex}` === key);
        const item = latest && mapper.snapshotCheckin(latest, threadId);
        if (item && latest) {
          let diff = snapshotCheckinDiffs.get(latest.row.key);
          if (!diff) { diff = new ThreadAgentEventProjectionDiff(); snapshotCheckinDiffs.set(latest.row.key, diff); }
          diff.diff([item]).forEach(event => appendTransient(event));
        }
        return;
      }
      historyAvailable.add(key);
      const current = traceHistoryData.value.get(key);
      const previousCheckin = current?.checkins.at(-1);
      const nextCheckin = data.checkins.at(-1);
      const previousMessage = current?.messages.at(-1);
      const nextMessage = data.messages.at(-1);
      const changed = !current || current.checkins.length !== data.checkins.length || current.messages.length !== data.messages.length ||
        previousCheckin?.createdAt !== nextCheckin?.createdAt || previousCheckin?.summary !== nextCheckin?.summary ||
        previousMessage?.createdAt !== nextMessage?.createdAt || previousMessage?.message !== nextMessage?.message;
      if (changed) {
        const histories = new Map(traceHistoryData.value);
        histories.set(key, data);
        traceHistoryData.value = histories;
      }
      historyEvents(agent, data, threadId);
    }).catch(() => {
      // The live snapshot and transcript remain usable if the optional history IPC is unavailable.
    }).finally(() => {
      historyPending.delete(key);
      if (!historyRefreshQueued.delete(key) || activeThreadId !== threadId) return;
      const latest = eventPresenter.project(sources.snapshot.value, threadId, now(), sources.decisions?.value ?? [])
        .agents.find(candidate => `${candidate.row.jobId}:${candidate.row.taskIndex}` === key);
      if (latest) loadHistory(latest, threadId);
    });
  };

  const refreshHistory = (agents: readonly PresentedThreadAgent[], threadId: string): void => {
    for (const agent of agents) loadHistory(agent, threadId);
  };

  const setHistoryTimer = (agents: readonly PresentedThreadAgent[], threadId: string): void => {
    if (!sources.traceHistory || !getCurrentScope()) return;
    const hasLiveAgent = agents.some(agent => !['done', 'failed', 'lost', 'stopped'].includes(agent.state));
    if (hasLiveAgent && historyTimer === undefined) {
      historyTimer = setInterval(() => {
        if (activeThreadId !== threadId) return;
        const latest = eventPresenter.project(sources.snapshot.value, threadId, now(), sources.decisions?.value ?? []);
        refreshHistory(latest.agents, threadId);
      }, 1_500);
    } else if (!hasLiveAgent && historyTimer !== undefined) {
      clearInterval(historyTimer);
      historyTimer = undefined;
    }
  };

  // Wake: the marker lands before the resynced snapshot, so the snapshot watcher reads it as history.
  watch(() => sources.baseline?.value, marker => {
    if (!marker || !activeThreadId) return;
    transientBaseline.establish(marker.snapshot, now(), now());
    snapshotScheduler.rebaseline(marker.snapshot);
    eventBuffer.clear();
  }, { flush: 'sync' });

  watch(() => [sources.threadId.value, sources.snapshot.value] as const, ([threadId, snapshot]) => {
    resetThread(threadId);
    if (!threadId) return;
    const agents = observeSnapshot(snapshot, threadId);
    refreshHistory(agents, threadId);
    setHistoryTimer(agents, threadId);
  }, { immediate: true, flush: 'sync' });

  const applyTranscript = (pending: { threadId: string; messages: readonly Message[]; agentName: string }): void => {
    if (activeThreadId !== pending.threadId || !pending.messages.length) return;
    if (!transcriptPrimed) {
      // Rows without their own timestamp are treated as old on the first read.
      const items = mapper.primaryTrace(pending.messages, pending.threadId, pending.agentName, Number.NEGATIVE_INFINITY);
      if (!items.length) return;
      // The transcript already on screen is history; only later rows may float.
      transcriptProjection.prime(items);
      transcriptPrimed = true;
      return;
    }
    const items = mapper.primaryTrace(pending.messages, pending.threadId, pending.agentName, now());
    transcriptProjection.diff(items).forEach(item => appendTransient(item));
  };

  const flushTranscript = (): void => {
    transcriptTimer = undefined;
    const pending = pendingTranscript;
    pendingTranscript = undefined;
    if (pending) applyTranscript(pending);
  };

  watch(() => {
    const threadId = sources.threadId.value;
    const agentName = sources.primaryAgentName?.value ?? 'Sulla';
    const messages = (sources.transcript?.value ?? []).slice(-40);
    const messageStates = messages.map(message => [
      String(message.id), message.kind,
      'status' in message ? String(message.status) : 'decision' in message ? String(message.decision) : '',
    ]);
    const last = messages[messages.length - 1];
    const lastTextLength = last && 'text' in last && typeof last.text === 'string' ? last.text.length : 0;
    const thoughtText = last?.kind === 'thinking' ? last.thoughts.join('\u0000') : '';
    const thoughtCompleted = last?.kind === 'thinking' ? last.completed : false;
    return JSON.stringify([threadId, agentName, messageStates, lastTextLength, thoughtText, thoughtCompleted]);
  }, () => {
    const threadId = sources.threadId.value;
    resetThread(threadId);
    if (!threadId) return;
    const pending = {
      threadId,
      messages: (sources.transcript?.value ?? []).slice(-40),
      agentName: sources.primaryAgentName?.value ?? 'Sulla',
    };
    if (!transcriptPrimed) {
      applyTranscript(pending);
      return;
    }
    pendingTranscript = pending;
    if (transcriptTimer === undefined) transcriptTimer = setTimeout(flushTranscript, 100);
  }, { immediate: true, flush: 'pre' });

  if (getCurrentScope()) onScopeDispose(() => {
    snapshotScheduler.dispose();
    if (historyTimer !== undefined) clearInterval(historyTimer);
    historyTimer = undefined;
    if (transcriptTimer !== undefined) clearTimeout(transcriptTimer);
    transcriptTimer = undefined;
    pendingTranscript = undefined;
  });

  return {
    projection,
    clock,
    snapshotClock,
    actionBlips,
    actionStatus,
    runEpoch: readonly(runEpoch),
    activityTrail,
    checkIns: computed(() => eventItems.value),
    traceHistories,
    attachConsumer: () => {
      if (consumerAttached) return;
      eventBuffer.clear();
      consumerAttached = true;
      subscription.open();
    },
    detachConsumer: () => {
      consumerAttached = false;
      subscription.close();
      eventBuffer.clear();
    },
    consumeCheckIns: () => eventBuffer.consume(),
    setRunActive: (active: boolean, rootTurnActive = active) => {
      if (active && !runActive) {
        runEpoch.value++;
        if (consumerAttached) subscription.open();
      }
      runActive = active;
      chatTurnActive.value = rootTurnActive;
      if (!active) eventBuffer.clear();
    },
    chartRoot: computed(() => mapper.chartRoot(projection.value, sources.threadId.value, chatTurnActive.value)),
    allActiveRoot,
    allActiveCount,
    snippetTick,
    statusItemShown: (event: StatusRollupShownEvent) => {
      if (!event.agentId || event.threadId !== sources.threadId.value) return;
      rememberShown(event.threadId, event.key);
      if (!avatarCoalescer.admit(event.agentId, event.key)) return;
      snippetTick.value = { agentId: event.agentId, sequence: ++snippetSequence };
    },
  };
}

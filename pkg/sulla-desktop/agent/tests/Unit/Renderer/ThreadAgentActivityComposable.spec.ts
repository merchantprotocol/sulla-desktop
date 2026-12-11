// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(async() => ({ success: false })) } }));
import { ThreadAgentActivityPresenter } from '@pkg/services/agentState/ThreadAgentActivityPresenter';
import { ThreadAgentEventBuffer, ThreadAgentEventProjectionDiff, useThreadAgentActivity } from '@pkg/pages/chat/composables/useThreadAgentActivity';
import type { AgentTraceHistoryData } from '@pkg/agent/app/Services/AgentTraceHistory';
import type { AgentStateRow, AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';
import type { DecisionRecord } from '@pkg/shared/decisions';
import type { WorkerChartAgent } from '@pkg/pages/chat/components/workerChart/workerChartModel';
import type { Message } from '@pkg/pages/chat/models/Message';
import { DetailedTimelineProjection } from '@pkg/pages/chat/components/transcript/DetailedTimelineProjection';

class RowFactory {
  create(key: string, rootThreadId: string, threadId: string | null, parentKey: string | null = null): AgentStateRow {
    const [jobId, task = '0'] = key.split(':');
    const [parentJobId, parentTask = ''] = parentKey?.split(':') ?? [];
    return {
      key, jobId, taskIndex: Number(task), parentJobId: parentJobId || null,
      parentTaskIndex: parentJobId ? Number(parentTask) : null, rootThreadId, threadId,
      depth: parentKey ? 1 : 0, agentId: `agent-${jobId}`, label: key,
      visibility: 'hidden', state: 'working', stateReason: null, killedByHuman: false,
      waitingOnChildren: 0, startedAt: '2026-11-23T17:00:00.000Z', endedAt: null,
      lastActivityAt: '2026-11-23T17:01:30.000Z', lastCheckinAt: null, lastCheckinSummary: null,
      canMessage: true, canStop: true, canOpen: true,
    };
  }
}

function iso(at: number): string { return new Date(at).toISOString(); }

function flatten(root: WorkerChartAgent | null): string[] {
  if (!root) return [];
  return [root.id, ...(root.children ?? []).flatMap(child => flatten(child))];
}

const useActivityWithConsumer = (sources: Parameters<typeof useThreadAgentActivity>[0]) => {
  const activity = useThreadAgentActivity(sources);
  activity.attachConsumer();
  return activity;
};

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await nextTick();
}

describe('useThreadAgentActivity', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('projects routed Decide records from its source into lane urgency', async() => {
    // risk: production wiring — an agent-held decision must not create a human blocker on its lane.
    const now = Date.parse('2026-11-26T12:00:00.000Z');
    const row = new RowFactory().create('worker-job:0', 'root', 'agent-tab');
    row.decisionIds = ['decision-1'];
    const decision: DecisionRecord = {
      id: 'decision-1', conversationId: 'agent-tab', channel: 'agent', title: 'Choose?', kind: 'question', status: 'pending',
      attention: 'active', createdAt: now - 1_000, expiresAt: now + 60_000,
      route: {
        authority: 'any', holderIndex: 0, holderSince: now - 500, history: [],
        chain: [
          { kind: 'agent', threadId: 'agent-tab', channel: 'agent', agentId: 'agent-worker' },
          { kind: 'human', threadId: 'root', channel: 'sulla-desktop', agentId: 'human' },
        ],
      },
    };
    const decisions = ref<DecisionRecord[]>([decision]);
    const scope = effectScope();
    let activity!: ReturnType<typeof useThreadAgentActivity>;
    scope.run(() => {
      activity = useThreadAgentActivity({
        snapshot: ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(now), rows: [row] }),
        threadId: ref<string | undefined>('root'), decisions, now: () => now,
      });
    });

    try {
      expect(activity.projection.value.agents[0]?.urgency).toBe('normal');
      decisions.value = [{ ...decision, route: { ...decision.route!, holderIndex: 1 } }];
      await nextTick();
      expect(activity.projection.value.agents[0]?.urgency).toBe('needs-you');
    } finally {
      scope.stop();
    }
  });

  // risk: burst replay — a source burst replaces the transient handoff value instead of building a backlog.
  it('keeps only the newest event in the mounted handoff buffer', () => {
    const buffer = new ThreadAgentEventBuffer();
    for (let index = 0; index < 60; index += 1) {
      buffer.append({
        key: `event-${index}`, threadId: 'thread-a', agentId: 'agent-a', agentName: 'Agent A',
        text: `Action ${index}`, observedAt: index + 1,
      });
    }

    expect(buffer.items.value).toHaveLength(1);
    expect(buffer.items.value[0]?.key).toBe('event-59');
  });

  // risk: streaming privacy and duplicate display — a revised thought replaces pending text, then an unchanged key stays silent.
  it('coalesces a thought revision before consume and suppresses unchanged transcript projections', () => {
    const projection = new ThreadAgentEventProjectionDiff();
    const buffer = new ThreadAgentEventBuffer();
    const thought = {
      key: 'trace:thread-a:thought:running', threadId: 'thread-a', agentId: 'chat:thread-a', agentName: 'Sulla',
      kind: 'thought' as const, text: 'Initial private reasoning', observedAt: 10,
    };
    const first = projection.diff([thought]);
    buffer.append(first[0]!);
    const revision = projection.diff([{ ...thought, text: 'Revised private reasoning', observedAt: 11 }]);
    expect(revision).toEqual([expect.objectContaining({ key: thought.key, text: 'Revised private reasoning', updateOnly: true })]);
    buffer.append(revision[0]!);

    expect(buffer.items.value).toEqual([expect.objectContaining({
      key: thought.key, text: 'Revised private reasoning', updateOnly: false,
    })]);
    buffer.consume();
    const stableTool = { ...thought, key: 'trace:thread-a:tool:running', kind: 'tool' as const, text: 'Reading file' };
    const stableToolProjection = new ThreadAgentEventProjectionDiff();
    stableToolProjection.diff([stableTool]);
    expect(stableToolProjection.diff([{ ...stableTool, observedAt: 12 }])).toEqual([]);
    expect(buffer.items.value).toEqual([]);
  });

  // Story: Jonathon can open or recreate a large chat without historical status floats or avatar blinks
  // Asked: 2026-12-10 · Source: wake-load epic PO request, story 1
  // Catches: snapshot, transcript, or first-read trace history replaying a stale composer status
  it('does not deliver the current snapshot, transcript, or first history read after subscribing', async() => {
    const now = Date.parse('2026-11-26T12:00:00.000Z');
    const row = {
      ...new RowFactory().create('worker-job:0', 'thread-a', null),
      lastActivityAt: iso(now - 30_000), lastCheckinAt: iso(now - 60_000), lastCheckinSummary: 'Cached check-in',
    };
    const history: AgentTraceHistoryData = {
      checkins: [{ step: '', summary: 'Cached history', filesTouched: [], blockers: [], createdAt: now - 20_000 }],
      messages: [],
    };
    const transcript = ref<readonly Message[]>([{
      id: 'old-tool' as Message['id'], kind: 'tool', createdAt: now - 10_000, tool: 'Read', desc: 'Cached transcript step', status: 'running',
    } as Message]);
    const activity = useThreadAgentActivity({
      snapshot: ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(now), rows: [row] }),
      threadId: ref<string | undefined>('thread-a'), transcript,
      traceHistory: async() => history,
      now: () => now,
    });
    await settle();

    activity.attachConsumer();
    await settle();
    expect(activity.checkIns.value).toEqual([]);
  });

  // risk: delayed historical hydration — a first IPC response cannot replay the last old check-in, but a later live row can.
  it('filters old first-read history and accepts a history event created after subscription', async() => {
    const subscribedAt = 1_000_000;
    let history: AgentTraceHistoryData = {
      checkins: [{ step: '', summary: 'Old check-in', filesTouched: [], blockers: [], createdAt: subscribedAt - 100 }],
      messages: [],
    };
    let resolveFirst!: (data: AgentTraceHistoryData | null) => void;
    let first = true;
    const row = new RowFactory().create('worker-job:0', 'thread-a', null);
    const snapshot = ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(subscribedAt), rows: [row] });
    const activity = useThreadAgentActivity({
      snapshot, threadId: ref<string | undefined>('thread-a'), now: () => subscribedAt,
      traceHistory: () => first
        ? (first = false, new Promise(resolve => { resolveFirst = resolve; }))
        : Promise.resolve(history),
    });
    activity.attachConsumer();
    resolveFirst(history);
    await settle();
    expect(activity.traceHistories.value.get('worker-job:0')).toEqual(history);
    expect(activity.checkIns.value).toEqual([]);

    history = {
      checkins: [...history.checkins, {
        step: 'verify', summary: 'Live check-in', filesTouched: [], blockers: [], createdAt: subscribedAt + 1,
      }],
      messages: [],
    };
    snapshot.value = { ...snapshot.value, version: 2, generatedAt: iso(subscribedAt + 2) };
    await settle();

    expect(activity.checkIns.value.map(item => item.text)).toEqual(['verify: Live check-in']);
    expect(activity.checkIns.value[0]?.observedAt).toBe(subscribedAt + 1);
  });

  // risk: duplicate feedback — a live snapshot check-in already consumed is not emitted again by its first history read.
  it('does not duplicate a live snapshot check-in when first history arrives afterward', async() => {
    const subscribedAt = 1_500_000;
    let resolveHistory!: (data: AgentTraceHistoryData | null) => void;
    let firstRead = true;
    const oldRow = new RowFactory().create('worker-job:0', 'thread-a', null);
    const snapshot = ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(subscribedAt), rows: [oldRow] });
    const liveAt = subscribedAt + 2;
    const history: AgentTraceHistoryData = {
      checkins: [{ step: 'verify', summary: 'Live check-in', filesTouched: [], blockers: [], createdAt: liveAt }],
      messages: [],
    };
    const activity = useActivityWithConsumer({
      snapshot, threadId: ref<string | undefined>('thread-a'), now: () => subscribedAt,
      traceHistory: () => firstRead
        ? (firstRead = false, new Promise(resolve => { resolveHistory = resolve; }))
        : Promise.resolve(history),
    });
    await settle();

    snapshot.value = { version: 2, generatedAt: iso(liveAt), rows: [{ ...oldRow,
      lastActivityAt: iso(liveAt), lastCheckinAt: iso(liveAt), lastCheckinSummary: 'Live check-in' }] };
    await nextTick();
    expect(activity.checkIns.value.map(item => item.text)).toEqual(['Live check-in']);
    activity.consumeCheckIns();

    resolveHistory(history);
    await settle();
    await settle();
    expect(activity.checkIns.value).toEqual([]);
  });

  // risk: authorized trace fallback — when history later becomes unavailable, a grandchild's live snapshot still appears.
  it('falls back to a grandchild snapshot check-in when its trace-history read returns null', async() => {
    const subscribedAt = 1_600_000;
    const rows = new RowFactory();
    const root = rows.create('root-job:0', 'thread-a', 'thread-a');
    const child = rows.create('child-job:0', 'thread-a', null, root.key);
    const grandchild = { ...rows.create('grandchild-job:0', 'thread-a', null, child.key), depth: 2 };
    let grandchildReads = 0;
    const snapshot = ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(subscribedAt), rows: [root, child, grandchild] });
    const activity = useActivityWithConsumer({
      snapshot, threadId: ref<string | undefined>('thread-a'), now: () => subscribedAt,
      traceHistory: async(_threadId, jobId) => {
        if (jobId === 'grandchild-job') {
          grandchildReads += 1;
          return grandchildReads === 1 ? { checkins: [], messages: [] } : null;
        }
        return { checkins: [], messages: [] };
      },
    });
    await settle();
    const liveAt = subscribedAt + 1;
    snapshot.value = { version: 2, generatedAt: iso(liveAt), rows: [root, child, {
      ...grandchild, lastActivityAt: iso(liveAt), lastCheckinAt: iso(liveAt), lastCheckinSummary: 'Grandchild fallback',
    }] };
    await settle();
    await settle();

    expect(grandchildReads).toBeGreaterThanOrEqual(2);
    expect(activity.checkIns.value.map(item => item.text)).toContain('Grandchild fallback');
    expect(activity.traceHistories.value.has('grandchild-job:0')).toBe(false);
  });

  // Story: Jonathon keeps durable trace history and transcript messages unchanged while transient replay is suppressed
  // Asked: 2026-12-10 · Source: wake-load epic PO request, story 3
  // Catches: transient filtering removing authorized history from the detail timeline
  it('shares authorized trace histories with the transcript projection and clears them on thread switch', async() => {
    const rows = new RowFactory();
    const threadId = ref<string | undefined>('thread-a');
    const row = rows.create('transcript-job:0', 'thread-a', null);
    const history: AgentTraceHistoryData = {
      checkins: [{ step: 'review', summary: 'History visible in Transcript', filesTouched: [], blockers: [], createdAt: 1_700_000 }],
      messages: [],
    };
    const activity = useThreadAgentActivity({
      snapshot: ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(1_700_000), rows: [row] }),
      threadId, now: () => 1_700_000, traceHistory: async() => history,
    });
    await settle();
    const launch = { id: 'launch-transcript-job' as Message['id'], kind: 'subagent_exchange', createdAt: 1_699_999,
      direction: 'to_agent', agentId: 'agent-transcript-job', label: 'Transcript worker', summary: 'Launch', detail: '',
      status: 'running', jobId: 'transcript-job', taskIndex: 0 } as Message;
    const timeline = new DetailedTimelineProjection().project([launch], [], undefined, undefined,
      activity.traceHistories.value);

    expect(activity.traceHistories.value.get('transcript-job:0')).toEqual(history);
    expect(timeline.some(item => item.kind === 'trace' && item.row.verb === 'Check-in' &&
      item.row.note?.includes('History visible in Transcript'))).toBe(true);
    threadId.value = 'thread-b';
    await nextTick();
    expect(activity.traceHistories.value.size).toBe(0);
  });

  // Story: Jonathon sees a new check-in once while the chat is open
  // Asked: 2026-12-10 · Source: wake-load epic PO request, story 4
  // Catches: live check-ins being suppressed with the historical baseline
  it('accepts a newly observed snapshot check-in without including the existing row history', async() => {
    let clock = 2_000_000;
    const oldRow = {
      ...new RowFactory().create('worker-job:0', 'thread-a', null),
      lastActivityAt: iso(clock - 10), lastCheckinAt: iso(clock - 20), lastCheckinSummary: 'Old status',
    };
    const snapshot = ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(clock), rows: [oldRow] });
    const activity = useThreadAgentActivity({ snapshot, threadId: ref<string | undefined>('thread-a'), now: () => clock });
    activity.attachConsumer();
    expect(activity.checkIns.value).toEqual([]);

    clock += 10;
    const liveAt = clock + 1;
    snapshot.value = {
      version: 2, generatedAt: iso(liveAt),
      rows: [{ ...oldRow, lastActivityAt: iso(liveAt), lastCheckinAt: iso(liveAt), lastCheckinSummary: 'Live check-in' }],
    };
    await nextTick();

    expect(activity.checkIns.value.map(item => item.text)).toContain('Live check-in');
    expect(activity.checkIns.value.some(item => item.text === 'Old status')).toBe(false);
    expect(activity.checkIns.value.every(item => item.observedAt > clock - 10)).toBe(true);
  });

  // risk: transcript replay — a historical tool row shown after mount cannot appear, while a new tool row does.
  it('primes old transcript rows and emits only later live transcript deltas', async() => {
    vi.useFakeTimers();
    const now = 3_000_000;
    const oldTool = { id: 'old' as Message['id'], kind: 'tool', createdAt: now - 1, tool: 'Read', desc: 'Old tool', status: 'running' } as Message;
    const transcript = ref<readonly Message[]>([oldTool]);
    const activity = useThreadAgentActivity({
      snapshot: ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(now), rows: [] }),
      threadId: ref<string | undefined>('thread-a'), transcript, now: () => now,
    });
    await nextTick();
    activity.attachConsumer();
    await settle();
    expect(activity.checkIns.value).toEqual([]);

    const liveTool = { id: 'live' as Message['id'], kind: 'tool', createdAt: now + 1, tool: 'Edit', desc: 'Live tool', status: 'running' } as Message;
    transcript.value = [oldTool, liveTool];
    await nextTick();
    await vi.advanceTimersByTimeAsync(100);
    await nextTick();
    // Tool rows show the safe tool label (#2986), never the free-text description.
    expect(activity.checkIns.value.map(item => item.text)).toEqual(['Edit']);
  });

  // risk: privacy — raw serialized tool arguments never leak into primary transcript status text.
  it('keeps raw tool input out of the primary transcript status projection', async() => {
    vi.useFakeTimers();
    const now = 3_500_000;
    const secret = 'RAW_TOOL_INPUT_SECRET_SENTINEL_7c91';
    const transcript = ref<readonly Message[]>([]);
    const activity = useActivityWithConsumer({
      snapshot: ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(now), rows: [] }),
      threadId: ref<string | undefined>('thread-a'), transcript, now: () => now,
    });
    const historical = { id: 'historical-private-tool' as Message['id'], kind: 'tool', createdAt: now - 1,
      tool: 'Read', recordedToolName: 'Read', desc: 'Historical private step', input: secret, status: 'running' } as Message;
    transcript.value = [historical];
    await nextTick();
    await vi.advanceTimersByTimeAsync(100);
    expect(activity.checkIns.value).toEqual([]);

    const live = { id: 'live-private-tool' as Message['id'], kind: 'tool', createdAt: now + 1,
      tool: 'Browser', recordedToolName: 'Browser', desc: 'Search the public page', input: secret, status: 'running' } as Message;
    transcript.value = [historical, live];
    await nextTick();
    await vi.advanceTimersByTimeAsync(100);

    expect(activity.checkIns.value.map(item => item.text)).toEqual(['Browser']);
    expect(JSON.stringify(activity.checkIns.value)).not.toContain(secret);
  });

  // risk: transcript source churn — rapid edits share one 100 ms projection flush and retain only the newest status.
  it('coalesces rapid transcript mutations for the 100 ms flush window', async() => {
    vi.useFakeTimers();
    const now = 3_600_000;
    const oldTool = { id: 'old-tool' as Message['id'], kind: 'tool', createdAt: now - 10, tool: 'Read', desc: 'Old', status: 'running' } as Message;
    const first = { id: 'new-1' as Message['id'], kind: 'tool', createdAt: now + 1, tool: 'Glob', desc: 'First update', status: 'running' } as Message;
    const second = { id: 'new-2' as Message['id'], kind: 'tool', createdAt: now + 2, tool: 'Grep', desc: 'Second update', status: 'running' } as Message;
    const newest = { id: 'new-3' as Message['id'], kind: 'tool', createdAt: now + 3, tool: 'Edit', desc: 'Newest update', status: 'running' } as Message;
    const transcript = ref<readonly Message[]>([oldTool]);
    const activity = useActivityWithConsumer({
      snapshot: ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(now), rows: [] }),
      threadId: ref<string | undefined>('thread-a'), transcript, now: () => now,
    });

    transcript.value = [oldTool, first];
    await nextTick();
    await vi.advanceTimersByTimeAsync(40);
    transcript.value = [oldTool, first, second];
    await nextTick();
    await vi.advanceTimersByTimeAsync(40);
    transcript.value = [oldTool, first, second, newest];
    await nextTick();
    await vi.advanceTimersByTimeAsync(19);
    expect(activity.checkIns.value).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(activity.checkIns.value.map(item => item.text)).toEqual(['Edit']);
  });

  // risk: detached replay — events arriving while no status line is mounted are discarded, not retained for a later mount.
  it('discards events while detached and does not deliver them after reattachment', async() => {
    vi.useFakeTimers();
    let clock = 4_000_000;
    const transcript = ref<readonly Message[]>([]);
    const activity = useActivityWithConsumer({
      snapshot: ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(clock), rows: [] }),
      threadId: ref<string | undefined>('thread-a'), transcript, now: () => clock,
    });
    activity.detachConsumer();
    clock += 100;
    transcript.value = [{ id: 'detached' as Message['id'], kind: 'tool', createdAt: clock, tool: 'Read', desc: 'Detached event', status: 'running' } as Message];
    await nextTick();
    await vi.advanceTimersByTimeAsync(100);
    await nextTick();
    expect(activity.checkIns.value).toEqual([]);

    activity.attachConsumer();
    await settle();
    expect(activity.checkIns.value).toEqual([]);
  });

  // risk: thread isolation and replay — switching to another conversation or back never seeds its last historical action.
  it('clears live events on thread changes and shows only a source timestamp newer than each thread subscription', async() => {
    let clock = 5_000_000;
    const rows = new RowFactory();
    const threadId = ref<string | undefined>('thread-a');
    const snapshot = ref<AgentStateSnapshot>({ version: 0, generatedAt: iso(clock), rows: [] });
    const activity = useActivityWithConsumer({ snapshot, threadId, now: () => clock });
    const liveA = { ...rows.create('job-a:0', 'thread-a', null), lastActivityAt: iso(clock + 1) };
    snapshot.value = { version: 1, generatedAt: iso(clock + 1), rows: [liveA] };
    await nextTick();
    expect(activity.checkIns.value[0]?.threadId).toBe('thread-a');
    activity.consumeCheckIns();
    activity.statusItemShown({ key: activity.projection.value.agents[0]?.row.key ?? '', agentId: 'job-a:0', threadId: 'thread-a' });

    clock += 1_000;
    const oldB = { ...rows.create('job-b:0', 'thread-b', null), lastActivityAt: iso(clock - 1) };
    threadId.value = 'thread-b';
    snapshot.value = { version: 2, generatedAt: iso(clock), rows: [liveA, oldB] };
    await nextTick();
    expect(activity.checkIns.value).toEqual([]);

    threadId.value = 'thread-a';
    snapshot.value = { version: 3, generatedAt: iso(clock + 1), rows: [liveA, oldB] };
    await nextTick();
    expect(activity.checkIns.value).toEqual([]);
  });

  // risk: stale status replay — a shown status remains remembered after the 512th check-in in that thread.
  it('keeps old shown keys suppressed for long-running threads', async() => {
    let clock = Date.parse('2026-11-26T12:00:00.000Z');
    const rows = new RowFactory();
    const oldAt = iso(clock - 100);
    const initialRow = {
      ...rows.create('job-a:0', 'thread-a', null),
      lastCheckinAt: oldAt,
      lastCheckinSummary: 'Old check-in',
      lastActivityAt: oldAt,
    };
    const snapshot = ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(clock), rows: [initialRow] });
    const activity = useActivityWithConsumer({ snapshot, threadId: ref<string | undefined>('thread-a'), now: () => clock });
    clock += 1_000;
    const liveAt = iso(clock + 1);
    const targetKey = `agent-checkin:thread-a:${initialRow.key}:${liveAt}:Old check-in`;
    activity.statusItemShown({ key: targetKey, agentId: 'job-a:0', threadId: 'thread-a' });
    for (let index = 0; index < 520; index += 1) {
      activity.statusItemShown({ key: `shown-${index}`, agentId: 'job-a:0', threadId: 'thread-a' });
    }

    snapshot.value = {
      version: 2, generatedAt: liveAt,
      rows: [{ ...initialRow, lastCheckinAt: liveAt, lastCheckinSummary: 'Old check-in', lastActivityAt: liveAt }],
    };
    await nextTick();

    expect(activity.checkIns.value).toEqual([]);
  });

  // risk: scope correctness — chart projections remain restricted to the active thread tree.
  it('keeps the chart inside the active thread', async() => {
    const rows = new RowFactory();
    const rootA = rows.create('job-a:0', 'thread-a', 'thread-a');
    const childA = rows.create('job-a-child:0', 'thread-a', null, rootA.key);
    const rootB = rows.create('job-b:0', 'thread-b', null);
    const activity = useActivityWithConsumer({
      snapshot: ref<AgentStateSnapshot>({ version: 1, generatedAt: '2026-11-23T17:02:00.000Z', rows: [rootA, childA, rootB] }),
      threadId: ref<string | undefined>('thread-a'),
      now: () => Date.parse('2026-11-23T17:02:00.000Z'),
    });

    expect(flatten(activity.chartRoot.value)).toEqual(['chat:thread-a', 'job-a:0', 'job-a-child:0']);
    expect(activity.checkIns.value).toEqual([]);
  });

  it('exposes a live all-active root and count across chats without leaking it into this-chat scope', async() => {
    // risk: cross-chat work is invisible and its pill/count goes stale while this chat is quiet.
    const rows = new RowFactory();
    const local = { ...rows.create('local:0', 'thread-a', null), state: 'parked' as const };
    const elsewhere = rows.create('elsewhere:0', 'thread-b', 'worker-tab');
    const snapshot = ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(1_700_000_000_000), rows: [local, elsewhere] });
    const activity = useActivityWithConsumer({ snapshot, threadId: ref<string | undefined>('thread-a'), now: () => 1_700_000_000_000 });

    expect(activity.allActiveCount.value).toBe(2);
    expect(flatten(activity.allActiveRoot.value)).toContain('elsewhere:0');
    expect(flatten(activity.chartRoot.value)).toEqual(['chat:thread-a', 'local:0']);

    snapshot.value = { version: 2, generatedAt: iso(1_700_000_000_001), rows: [local, { ...elsewhere, state: 'done' }] };
    await settle();

    expect(activity.allActiveCount.value).toBe(1);
    expect(flatten(activity.allActiveRoot.value)).toEqual(['all-active', 'chat:thread-a', 'local:0']);
  });

  // risk: dropped live events — an agent clock behind the renderer must not hide a fresh check-in (A2).
  it('delivers a live check-in whose agent clock lags the renderer clock', async() => {
    const rendererNow = Date.parse('2026-11-26T12:00:00.000Z');
    const row = { ...new RowFactory().create('worker-job:0', 'thread-a', null), lastActivityAt: iso(rendererNow - 60_000) };
    const snapshot = ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(rendererNow), rows: [row] });
    const activity = useActivityWithConsumer({ snapshot, threadId: ref<string | undefined>('thread-a'), now: () => rendererNow });
    expect(activity.checkIns.value).toEqual([]);

    const agentClockAt = iso(rendererNow - 8_000);
    snapshot.value = {
      version: 2, generatedAt: agentClockAt,
      rows: [{ ...row, lastCheckinAt: agentClockAt, lastCheckinSummary: 'Fresh from a slow clock' }],
    };
    await nextTick();

    expect(activity.checkIns.value.map(item => item.text)).toContain('Fresh from a slow clock');
  });

  // risk: missing live status — a state the agent derives from silence (quiet) keeps its old lastActivityAt but is news (A2).
  it('delivers a live quiet transition whose lastActivityAt did not move', async() => {
    const rendererNow = Date.parse('2026-11-26T12:00:00.000Z');
    const silentSince = iso(rendererNow - 6 * 60_000);
    const row = { ...new RowFactory().create('worker-job:0', 'thread-a', null), lastActivityAt: silentSince };
    const snapshot = ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(rendererNow), rows: [row] });
    const activity = useActivityWithConsumer({ snapshot, threadId: ref<string | undefined>('thread-a'), now: () => rendererNow });
    expect(activity.checkIns.value).toEqual([]);

    snapshot.value = { version: 2, generatedAt: iso(rendererNow + 1_000), rows: [{ ...row, state: 'quiet', lastActivityAt: silentSince }] };
    await nextTick();

    expect(activity.checkIns.value.map(item => item.text)).toEqual(['Quiet']);
  });

  // risk: stale status replay — a delta carrying a source time far older than the skew window stays silent (A1).
  it('does not deliver a live delta whose source time is far older than the subscription', async() => {
    const rendererNow = Date.parse('2026-11-26T12:00:00.000Z');
    const row = { ...new RowFactory().create('worker-job:0', 'thread-a', null), lastActivityAt: iso(rendererNow - 600_000) };
    const snapshot = ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(rendererNow), rows: [row] });
    const activity = useActivityWithConsumer({ snapshot, threadId: ref<string | undefined>('thread-a'), now: () => rendererNow });

    const oldAt = iso(rendererNow - 300_000);
    snapshot.value = { version: 2, generatedAt: iso(rendererNow), rows: [{ ...row, lastCheckinAt: oldAt, lastCheckinSummary: 'Hours-old note' }] };
    await nextTick();

    expect(activity.checkIns.value).toEqual([]);
  });

  // risk: stale status replay — an old transcript row without its own timestamp is not stamped "now" on open (A1).
  it('treats an untimestamped transcript row as old on the first read', async() => {
    vi.useFakeTimers();
    let clock = 4_000_000;
    const transcript = ref<readonly Message[]>([]);
    const activity = useActivityWithConsumer({
      snapshot: ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(clock), rows: [] }),
      threadId: ref<string | undefined>('thread-a'), transcript, now: () => clock,
    });
    clock += 1_000;
    transcript.value = [{ id: 'restored' as Message['id'], kind: 'tool', createdAt: Number.NaN, tool: 'Read', desc: 'Restored', status: 'running' } as Message];
    await settle();
    await vi.advanceTimersByTimeAsync(100);

    expect(activity.checkIns.value).toEqual([]);
  });

  // risk: truthful chat state — the chat root follows its own turn, even while sub-agents keep the line open.
  it('shows the chat root as Working only during its own turn while sub-agents can keep the line live', async() => {
    const now = Date.parse('2026-11-23T17:02:00.000Z');
    const manager = { ...new RowFactory().create('manager:0', 'thread-a', 'thread-a'), state: 'parked' as const };
    const worker = { ...new RowFactory().create('worker:0', 'thread-a', null), lastActivityAt: iso(now - 60_000) };
    const snapshot = ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(now), rows: [manager, worker] });
    const activity = useActivityWithConsumer({ snapshot, threadId: ref<string | undefined>('thread-a'), now: () => now });

    activity.setRunActive(false);
    expect(activity.chartRoot.value?.state).toBe('idle');
    activity.setRunActive(true);
    expect(activity.chartRoot.value?.state).toBe('working');

    // Root idle, a sub-agent still working: the chart root is idle but the line keeps delivering.
    activity.setRunActive(true, false);
    expect(activity.chartRoot.value?.state).toBe('idle');
    const liveAt = iso(now + 1);
    snapshot.value = { version: 2, generatedAt: liveAt, rows: [manager, { ...worker, lastCheckinAt: liveAt, lastCheckinSummary: 'Sub-agent step' }] };
    await nextTick();
    expect(activity.checkIns.value.map(item => item.text)).toContain('Sub-agent step');
  });

  // risk: stale ticker resurrection — a rapid restart must get a new run generation.
  it('advances the run epoch once for each fresh active turn', () => {
    const activity = useThreadAgentActivity({
      snapshot: ref<AgentStateSnapshot>({ version: 0, generatedAt: '2026-11-23T17:02:00.000Z', rows: [] }),
      threadId: ref<string | undefined>('thread-a'),
    });

    expect(activity.runEpoch.value).toBe(0);
    activity.setRunActive(false);
    activity.setRunActive(true);
    activity.setRunActive(true);
    expect(activity.runEpoch.value).toBe(1);

    activity.setRunActive(false);
    activity.setRunActive(true);
    expect(activity.runEpoch.value).toBe(2);
  });

  // risk: stale activity — a terminal turn clears buffered child events, and late child activity never replays after remount.
  it.each([
    ['turn completion', 'done'],
    ['stop', 'stopped'],
    ['error', 'failed'],
  ] as const)('clears ticker state on %s and ignores late child activity after remount', async(_ending, terminalState) => {
    const now = Date.parse('2026-11-23T17:02:00.000Z');
    const liveChild = { ...new RowFactory().create('worker-job:0', 'thread-a', null), lastActivityAt: iso(now - 60_000) };
    const snapshot = ref<AgentStateSnapshot>({ version: 1, generatedAt: iso(now), rows: [liveChild] });
    const threadId = ref<string | undefined>('thread-a');
    const activity = useActivityWithConsumer({ snapshot, threadId, now: () => now });
    snapshot.value = { version: 2, generatedAt: iso(now + 1), rows: [{ ...liveChild, lastCheckinAt: iso(now + 1), lastCheckinSummary: 'Before end' }] };
    await nextTick();
    expect(activity.checkIns.value.map(item => item.text)).toContain('Before end');

    activity.setRunActive(false);
    expect(activity.checkIns.value).toEqual([]);

    snapshot.value = {
      version: 3, generatedAt: iso(now + 2),
      rows: [{ ...liveChild, state: terminalState, endedAt: iso(now + 2), lastActivityAt: iso(now + 2), lastCheckinAt: iso(now + 2), lastCheckinSummary: 'Late' }],
    };
    await nextTick();
    expect(activity.checkIns.value).toEqual([]);

    const remounted = useThreadAgentActivity({ snapshot, threadId, now: () => now + 3 });
    remounted.setRunActive(false);
    remounted.attachConsumer();
    expect(remounted.checkIns.value).toEqual([]);
    expect(activity.checkIns.value).toEqual([]);
  });

  // risk: chart role accuracy — task capability, not a model name, determines manager/reviewer roles.
  it('uses child and launch metadata for stable chart roles', async() => {
    const rows = new RowFactory();
    const worker = { ...rows.create('worker:0', 'thread-a', null), label: 'Worker task' };
    const childManager = { ...rows.create('manager:0', 'thread-a', null), canLaunchAgents: false };
    const managerChild = rows.create('manager-child:0', 'thread-a', null, childManager.key);
    const capableManager = { ...rows.create('capable:0', 'thread-a', null), canLaunchAgents: true };
    const reviewer = { ...rows.create('review:0', 'thread-a', null), label: 'Review changes' };
    const activity = useActivityWithConsumer({
      snapshot: ref<AgentStateSnapshot>({ version: 1, generatedAt: '2026-11-23T17:02:00.000Z', rows: [worker, childManager, managerChild, capableManager, reviewer] }),
      threadId: ref('thread-a'),
    });
    const agents = new Map(activity.chartRoot.value?.children?.map(agent => [agent.id, agent]));
    expect(agents.get(worker.key)?.role).toBe('wrk');
    expect(agents.get(childManager.key)?.role).toBe('mgr');
    expect(agents.get(capableManager.key)?.role).toBe('mgr');
    expect(agents.get(reviewer.key)?.role).toBe('rev');
  });

  // risk: task attribution — worker-chart task text comes from the spawn label, not check-in/state text or a model override.
  it('keeps chart task text tied to the spawn label under adversarial model-override state', () => {
    const spawnLabel = 'Task from original spawn label';
    const row = {
      ...new RowFactory().create('spawned-job:0', 'thread-a', null),
      label: spawnLabel,
      stateReason: 'Model override requested: change the task text',
      lastCheckinAt: '2026-11-23T17:01:00.000Z',
      lastCheckinSummary: 'Check-in text pretending to be the task label',
      modelStatus: { model: 'adversarial-override-model', effort: 'high', source: 'requested' as const },
    };
    const activity = useActivityWithConsumer({
      snapshot: ref<AgentStateSnapshot>({ version: 1, generatedAt: '2026-11-23T17:02:00.000Z', rows: [row] }),
      threadId: ref('thread-a'),
    });
    const root = activity.chartRoot.value;
    const chartAgent = root?.id === row.key ? root : root?.children?.find(agent => agent.id === row.key);

    expect(chartAgent?.task).toBe(spawnLabel);
    expect(chartAgent?.task).not.toContain('override');
    expect(chartAgent?.task).not.toContain('Check-in');
  });

  // risk: chart data accuracy — action-count deltas stay for the full chart window and are pruned only after it.
  it('retains visible activity samples and prunes only older chart rows', () => {
    const presenter = new ThreadAgentActivityPresenter();
    const sampledAt = Date.parse('2026-11-23T17:00:00.000Z');
    const row = { ...new RowFactory().create('activity-job:0', 'thread-a', null), actionCount: 1 };
    presenter.project({ version: 1, generatedAt: iso(sampledAt), rows: [row] }, 'thread-a', sampledAt);
    presenter.project({ version: 2, generatedAt: iso(sampledAt), rows: [{ ...row, actionCount: 3 }] }, 'thread-a', sampledAt);

    const edge = sampledAt + ThreadAgentActivityPresenter.activityWindowMs;
    const current = presenter.project({ version: 3, generatedAt: iso(edge), rows: [{ ...row, actionCount: 3 }] }, 'thread-a', edge);
    expect(current.agents[0]?.activity).toEqual([{ at: sampledAt, count: 2 }]);
    const next = presenter.project({ version: 4, generatedAt: iso(edge + 2), rows: [{ ...row, actionCount: 3 }] }, 'thread-a', edge + 2);
    expect(next.agents[0]?.activity).toEqual([]);
  });

  // risk: live feedback — each visible status event ticks the matching chart agent exactly once per display.
  it('publishes thread-scoped status snippets as monotonic chart ticks', async() => {
    const threadId = ref<string | undefined>('thread-a');
    const activity = useThreadAgentActivity({
      snapshot: ref<AgentStateSnapshot>({ version: 0, generatedAt: iso(Date.now()), rows: [] }), threadId,
    });
    activity.statusItemShown({ key: 'one', agentId: 'job-one:0', threadId: 'thread-a' });
    expect(activity.snippetTick.value).toEqual({ agentId: 'job-one:0', sequence: 1 });
    activity.statusItemShown({ key: 'two', agentId: 'job-two:0', threadId: 'thread-a' });
    expect(activity.snippetTick.value).toEqual({ agentId: 'job-two:0', sequence: 2 });
    activity.statusItemShown({ key: 'stale', agentId: 'job-old:0', threadId: 'thread-old' });
    expect(activity.snippetTick.value).toEqual({ agentId: 'job-two:0', sequence: 2 });
    threadId.value = 'thread-b';
    await nextTick();
    expect(activity.snippetTick.value).toBeNull();
  });
});

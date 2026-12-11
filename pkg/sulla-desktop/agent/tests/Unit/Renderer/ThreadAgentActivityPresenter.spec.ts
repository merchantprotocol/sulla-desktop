// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import '../../Support/TestHomeEnv';

import { ThreadAgentActivityPresenter } from '@pkg/services/agentState/ThreadAgentActivityPresenter';
import { ThreadAgentActivityMapper } from '@pkg/pages/chat/composables/ThreadAgentActivityMapper';
import { ThreadAgentActivitySnapshotScheduler } from '@pkg/pages/chat/composables/ThreadAgentActivitySnapshotScheduler';
import { WorkerChartActivityBuckets } from '@pkg/pages/chat/components/workerChart/workerChartModel';
import { RunActivityTracker } from '@pkg/agent/services/RunActivity';
import type { AgentStateRow, AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';
import type { DecisionRecord } from '@pkg/shared/decisions';

class RowFactory {
  create(key: string, rootThreadId: string | null, parentKey: string | null = null, threadId: string | null = null): AgentStateRow {
    const [jobId, task = '0'] = key.split(':');
    const [parentJobId, parentTask = ''] = parentKey?.split(':') ?? [];
    return {
      key, jobId, taskIndex: Number(task), parentJobId: parentJobId || null,
      parentTaskIndex: parentJobId ? Number(parentTask) : null, rootThreadId, threadId,
      depth: parentKey ? 1 : 0, agentId: 'codex-sol-worker', label: key,
      visibility: 'hidden', state: 'working', stateReason: null, killedByHuman: false,
      waitingOnChildren: 0, startedAt: null, endedAt: null,
      lastActivityAt: '2026-11-23T17:00:00.000Z', actionCount: 0, lastCheckinAt: null,
      lastCheckinSummary: null, canMessage: true, canStop: true, canOpen: true,
    };
  }
}

const at = Date.parse('2026-11-23T17:02:00.000Z');
const snapshot = (version: number, rows: AgentStateRow[]): AgentStateSnapshot => ({ version, generatedAt: new Date(at).toISOString(), rows });

describe('ThreadAgentActivityPresenter', () => {
  it('keeps a root chat private while retaining a same-root orphan under its root', () => {
    // risk: cross-chat agent data disclosure
    const factory = new RowFactory();
    const direct = factory.create('direct:0', 'root');
    const orphan = factory.create('orphan:0', 'root', 'missing:0');
    const other = factory.create('other:0', 'another-chat');
    other.decisionIds = ['private-decision'];
    direct.decisionIds = ['current-decision'];
    const projection = new ThreadAgentActivityPresenter().project(snapshot(1, [direct, orphan, other]), 'root', at);

    expect(projection.scope).toBe('root');
    expect(projection.agents.map(agent => agent.row.key)).toEqual(['direct:0', 'orphan:0']);
    expect(projection.decisionIds).toEqual(['current-decision']);
  });

  it('limits an exact child-tab match to its descendants within the proven root', () => {
    // risk: cross-thread agent data disclosure
    const factory = new RowFactory();
    const manager = factory.create('manager:0', 'root');
    const child = factory.create('child:0', 'root', manager.key, 'child-tab');
    const descendant = factory.create('descendant:0', 'root', child.key);
    const sibling = factory.create('sibling:0', 'root', manager.key);
    const unrelated = factory.create('unrelated:0', 'other-root', null, 'other-tab');
    const reusedLaunch = { ...factory.create('reused-launch:0', 'original-root'), parentThreadId: 'child-tab' } as AgentStateRow;
    const reusedDescendant = factory.create('reused-descendant:0', 'original-root', reusedLaunch.key);
    const projection = new ThreadAgentActivityPresenter().project(snapshot(1, [manager, child, descendant, sibling, unrelated, reusedLaunch, reusedDescendant]), 'child-tab', at);

    expect(projection.scope).toBe('child');
    expect(projection.agents.map(agent => agent.row.key)).toEqual(expect.arrayContaining(['child:0', 'descendant:0', 'reused-launch:0', 'reused-descendant:0']));
    expect(projection.agents).toHaveLength(4);
    expect(projection.agents.some(agent => agent.row.key === 'unrelated:0')).toBe(false);
  });

  it('keeps direct-parent rows and their descendants visible on a reused delegated tab', () => {
    // risk: reused completed delegated tabs lose agents launched from the now-current thread.
    const factory = new RowFactory();
    const original = { ...factory.create('original:0', 'reused-tab'), state: 'done' as const };
    const launched = { ...factory.create('new-manager:0', 'original-root'), parentThreadId: 'reused-tab' } as AgentStateRow;
    const descendant = factory.create('new-child:0', 'original-root', launched.key);
    const projection = new ThreadAgentActivityPresenter().project(snapshot(1, [original, launched, descendant]), 'reused-tab', at);

    expect(projection.scope).toBe('root');
    expect(projection.agents.map(agent => agent.row.key)).toEqual(expect.arrayContaining(['original:0', 'new-manager:0', 'new-child:0']));
    expect(projection.agents).toHaveLength(3);
  });

  it('projects direct-parent descendants even when the tab has no original root row or child-thread match', () => {
    // risk: completed delegated tab reuse can outlive its original job and child thread.
    const factory = new RowFactory();
    const launched = { ...factory.create('reused-launch:0', 'other-root'), parentThreadId: 'reused-tab' } as AgentStateRow;
    const descendant = factory.create('reused-descendant:0', 'other-root', launched.key);
    const projection = new ThreadAgentActivityPresenter().project(snapshot(1, [launched, descendant]), 'reused-tab', at);

    expect(projection.scope).toBe('root');
    expect(projection.agents.map(agent => agent.row.key)).toEqual(['reused-launch:0', 'reused-descendant:0']);
  });

  it('projects every active chat in a grouped all-active chart with a deduplicated count', () => {
    // risk: active agents in other chats are invisible from a single thread's chart.
    const factory = new RowFactory();
    const rootA = factory.create('root-a:0', 'chat-a');
    const childA = factory.create('child-a:0', 'chat-a', rootA.key);
    const rootB = factory.create('root-b:0', 'chat-b');
    const completed = { ...factory.create('old:0', 'chat-b'), state: 'done' as const };
    const presenter = new ThreadAgentActivityPresenter();
    const allActive = presenter.projectAllActive(snapshot(1, [rootA, childA, rootB, rootA, completed]), at);
    const mapped = new ThreadAgentActivityMapper({} as any).allActiveRoot(allActive);

    expect(allActive.allActiveCount).toBe(3);
    expect(mapped?.children?.map(group => group.id)).toEqual(['chat:chat-a', 'chat:chat-b']);
    expect(mapped?.children?.[0].children?.map(child => child.id)).toEqual(['root-a:0']);
    expect(mapped?.children?.[0].children?.[0].children?.map(child => child.id)).toEqual(['child-a:0']);
  });

  it('uses conversation titles for all-active groups and sensible labels when a title is unavailable', () => {
    const factory = new RowFactory();
    const titled = { ...factory.create('titled:0', 'chat-a'), label: 'Titled task' };
    const fallback = { ...factory.create('fallback:0', 'thread_abcdefgh'), label: 'Review the plan' };
    const other = { ...factory.create('other:0', null), label: '', agentId: null };
    const projected = new ThreadAgentActivityPresenter().projectAllActive(snapshot(1, [titled, fallback, other]), at);
    const mapped = new ThreadAgentActivityMapper({} as any).allActiveRoot(projected, id => id === 'chat-a' ? 'Quarterly close' : undefined);
    const groups = new Map(mapped?.children?.map(group => [group.id, group]));

    expect(groups.get('chat:chat-a')).toMatchObject({ name: 'Quarterly close', initials: 'QC', usageThreadId: 'chat-a' });
    expect(groups.get('chat:thread_abcdefgh')).toMatchObject({ name: 'Review the plan', initials: 'RT', usageThreadId: 'thread_abcdefgh' });
    expect(groups.get('chat:thread_abcdefgh')?.name).not.toMatch(/^Chat thread_/);
    expect(groups.get('chat:other')).toMatchObject({ name: 'Other activity', usageThreadId: null });
  });

  it('computes actionable row keys without requiring a tree projection', () => {
    const factory = new RowFactory();
    const row = factory.create('waiting:0', 'chat-a');
    row.decisionIds = ['decision-1'];
    const attention: DecisionRecord = {
      id: 'decision-1', conversationId: 'chat-a', channel: 'chat', title: 'Approve operation',
      kind: 'approval', status: 'pending', createdAt: at - 1, expiresAt: at + 60_000,
      attention: 'active',
    };
    const keys = ThreadAgentActivityPresenter.actionableRowKeys(snapshot(1, [row]), at, [attention]);

    expect(keys).toEqual(new Set(['waiting:0']));
  });

  it('keeps a finished sibling in All active while excluding it from the active count', () => {
    // risk: a completed task in a still-running multi-task job disappears from the chart.
    const factory = new RowFactory();
    const finished = { ...factory.create('multi-task:0', 'chat-a'), state: 'done' as const };
    const working = { ...factory.create('multi-task:1', 'chat-a'), state: 'working' as const };
    const presenter = new ThreadAgentActivityPresenter();
    const allActive = presenter.projectAllActive(snapshot(1, [finished, working]), at);
    const mapped = new ThreadAgentActivityMapper({} as any).allActiveRoot(allActive);
    const taskRows = mapped?.children?.[0].children ?? [];

    expect(allActive.allActiveCount).toBe(1);
    expect(allActive.agents.map(agent => agent.row.key)).toEqual(['multi-task:1']);
    expect(taskRows.map(agent => agent.id)).toEqual(['multi-task:1', 'multi-task:0']);
    expect(taskRows.find(agent => agent.id === 'multi-task:0')?.state).toBe('done');
  });

  it('includes terminal rows with a human-actionable decision in the active count', () => {
    // risk: a user waiting on an agent decision loses its actionable row from All active.
    const row = new RowFactory().create('actionable:0', 'chat-b');
    row.threadId = 'actionable-tab';
    row.state = 'done';
    row.decisionIds = ['needs-human'];
    const decision: DecisionRecord = {
      id: 'needs-human', conversationId: 'actionable-tab', channel: 'agent', kind: 'question', status: 'pending', attention: 'active',
      title: 'Choose?', createdAt: at - 1_000, expiresAt: at + 60_000,
      route: {
        authority: 'any', holderIndex: 1, holderSince: at - 500, history: [],
        chain: [
          { kind: 'agent', threadId: 'actionable-tab', channel: 'agent', agentId: 'worker' },
          { kind: 'human', threadId: 'chat-b', channel: 'sulla-desktop', agentId: 'human' },
        ],
      },
    };
    const active = new ThreadAgentActivityPresenter().projectAllActive(snapshot(1, [row]), at, [decision]);

    expect(active.allActiveCount).toBe(1);
    expect(active.agents[0].urgency).toBe('needs-you');
  });

  it('publishes promptly when another chat changes its global active-agent rows', () => {
    // risk: cross-chat active counts and the All active chart remain stale behind a quiet scoped chat.
    vi.useFakeTimers();
    try {
      const factory = new RowFactory();
      const local = { ...factory.create('local:0', 'chat-a'), state: 'parked' as const };
      const elsewhere = factory.create('elsewhere:0', 'chat-b');
      const initial = snapshot(1, [local, elsewhere]);
      let published = initial;
      const scheduler = new ThreadAgentActivitySnapshotScheduler(initial, { publish: value => { published = value } });
      scheduler.observe(initial, 'chat-a');
      const next = snapshot(2, [local, { ...elsewhere, state: 'done' as const }]);

      scheduler.observe(next, 'chat-a');

      expect(published).toBe(next);
      scheduler.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses an ambiguous child-thread match spanning multiple roots', () => {
    // risk: guessing ownership can leak a different chat's agents
    const factory = new RowFactory();
    const firstRoot = factory.create('first:0', 'root-a', null, 'shared-tab');
    const secondRoot = factory.create('second:0', 'root-b', null, 'shared-tab');
    const projection = new ThreadAgentActivityPresenter().project(snapshot(1, [firstRoot, secondRoot]), 'shared-tab', at);

    expect(projection.scope).toBe('empty');
    expect(projection.agents).toEqual([]);
  });

  it('returns an empty projection for an undefined thread with multiple shared null-root rows', () => {
    // risk: displaying unowned or cross-chat agent data without a selected thread
    const factory = new RowFactory();
    const host = factory.create('host:0', null);
    host.decisionIds = ['host-decision'];
    const sharedHost = factory.create('shared-host:0', null);
    sharedHost.decisionIds = ['shared-host-decision'];
    const chat = factory.create('chat:0', 'root');
    const otherChat = factory.create('other:0', 'other-root');
    const projection = new ThreadAgentActivityPresenter().project(snapshot(1, [host, sharedHost, chat, otherChat]), undefined, at);

    expect(projection.scope).toBe('empty');
    expect(projection.roots).toEqual([]);
    expect(projection.agents).toEqual([]);
    expect(projection.decisionIds).toEqual([]);
    expect(projection.openDecisionIds).toEqual([]);
  });

  it('clears observations on thread switch and rejects stale snapshots', () => {
    // risk: stale agent check-ins leaking into a newly selected chat
    const factory = new RowFactory();
    const first = factory.create('first:0', 'first-chat');
    first.lastCheckinAt = new Date(at - 1_000).toISOString();
    first.lastCheckinSummary = 'private earlier update';
    const presenter = new ThreadAgentActivityPresenter();
    const next = factory.create('next:0', 'next-chat');
    const sameSnapshot = snapshot(4, [first, next]);
    presenter.project(sameSnapshot, 'first-chat', at);
    const current = presenter.project(sameSnapshot, 'next-chat', at);
    const stale = presenter.project(snapshot(3, [first]), 'next-chat', at);

    expect(current.agents.map(agent => agent.row.key)).toEqual(['next:0']);
    expect(stale).toBe(current);
    expect(stale.agents[0].checkins).toEqual([]);
  });

  it('bounds check-ins, retains all count deltas in the chart window, and normalizes urgency', () => {
    // risk: losing real activity counts or incorrectly prioritizing status
    const row = new RowFactory().create('agent:0', 'root');
    const presenter = new ThreadAgentActivityPresenter();
    let projection = presenter.project(snapshot(1, [row]), 'root', at);
    for (let version = 2; version <= 40; version++) {
      row.lastActivityAt = new Date(at - (40 - version) * 1_000).toISOString();
      row.actionCount = version;
      row.lastCheckinAt = row.lastActivityAt;
      row.lastCheckinSummary = `update ${version}`;
      row.state = version === 40 ? 'blocked' : 'working';
      projection = presenter.project(snapshot(version, [row]), 'root', at);
    }
    expect(projection.agents[0].checkins).toHaveLength(6);
    expect(projection.agents[0].checkins[0].summary).toBe('update 35');
    expect(projection.agents[0].activity).toHaveLength(39);
    expect(projection.agents[0].state).toBe('blocked');
    expect(projection.agents[0].urgency).toBe('normal');
    expect(projection.agents[0].initials).toBe('CS');
  });

  it('keeps the last six check-ins independent of the 150-second activity window and stable marker', () => {
    // risk: losing useful status history or changing the chart/status marker when a label changes
    const row = new RowFactory().create('stable:0', 'root');
    row.agentId = null;
    row.lastCheckinAt = new Date(at - 300_000).toISOString();
    row.lastCheckinSummary = 'earlier check-in';
    const presenter = new ThreadAgentActivityPresenter();
    const first = presenter.project(snapshot(1, [row]), 'root', at).agents[0];

    row.label = 'renamed label';
    const second = presenter.project(snapshot(2, [row]), 'root', at).agents[0];

    expect(second.checkins).toEqual([{ at: row.lastCheckinAt, summary: 'earlier check-in' }]);
    expect(second.initials).toBe(first.initials);
  });

  it('bins every cumulative action delta, including a 500-action burst, in the worker chart', () => {
    // risk: activity bursts between snapshots must not collapse or flatten in the chart
    const row = new RowFactory().create('actions:0', 'root');
    const presenter = new ThreadAgentActivityPresenter();
    const mapper = new ThreadAgentActivityMapper({} as any);
    const buckets = new WorkerChartActivityBuckets();
    presenter.project(snapshot(1, [row]), 'root', at);

    row.actionCount = 4;
    presenter.project(snapshot(2, [row]), 'root', at + 6_000);
    row.lastActivityAt = new Date(at + 7_000).toISOString();
    const unchanged = presenter.project(snapshot(3, [row]), 'root', at + 7_000);
    expect(unchanged.agents[0].activity).toHaveLength(1);
    row.actionCount = 507;
    const projection = presenter.project(snapshot(4, [row]), 'root', at + 10_500);
    const chart = mapper.chartRoot(projection, 'root')!;
    const values = buckets.values(chart.children?.[0].activity, at + 10_500);

    expect(values[42]).toBe(4);
    expect(values[43]).toBe(503);
    expect(values.reduce((total, value) => total + value, 0)).toBe(507);
    expect(buckets.scale(5, 503)).toBeGreaterThan(0);
    expect(buckets.scale(5, 503)).toBeLessThan(1);
    expect(buckets.scale(503, 503)).toBe(1);
    expect(buckets.scale(0, 503)).toBe(0.04);
  });

  it('preserves recorded model and tool boundaries as exact activity-window counts', () => {
    // risk: activity accuracy — only each model request and tool start should reach the rolling chart bins
    let now = at;
    const taskKey = 'recorded-actions#0';
    const metadata = { activityKeys: [taskKey] };
    const tracker = new RunActivityTracker(
      { acquire: () => undefined, release: () => undefined },
      { inFlight: () => undefined, clearKey: () => undefined },
      () => now,
    );
    tracker.begin(taskKey);
    const row = new RowFactory().create('recorded-actions:0', 'root');
    const presenter = new ThreadAgentActivityPresenter();
    const mapper = new ThreadAgentActivityMapper({} as any);
    const buckets = new WorkerChartActivityBuckets();
    let version = 1;
    let projection = presenter.project(snapshot(version, [row]), 'root', now);
    const actions = [
      () => tracker.recordActionForMetadata(metadata, 'request_start'),
      () => tracker.recordActionForMetadata(metadata, 'request_start'),
      () => tracker.recordActionForMetadata(metadata, 'tool_start', 'shell', 'tool-1'),
      () => tracker.recordActionForMetadata(metadata, 'tool_end', 'shell', 'tool-1'),
      () => tracker.recordActionForMetadata(metadata, 'request_start'),
      () => tracker.recordActionForMetadata(metadata, 'tool_start', 'sulla github/get_pr', 'tool-2'),
      () => tracker.recordActionForMetadata(metadata, 'tool_end', 'sulla github/get_pr', 'tool-2'),
    ];
    const expectedCounts = [1, 2, 3, 3, 4, 5, 5];

    for (let index = 0; index < actions.length; index++) {
      now += 1_000;
      actions[index]();
      row.actionCount = tracker.actionCount(taskKey);
      expect(row.actionCount).toBe(expectedCounts[index]);
      projection = presenter.project(snapshot(++version, [row]), 'root', now);
    }

    const chart = mapper.chartRoot(projection, 'root')!;
    const values = buckets.values(chart.children?.[0].activity, now);
    expect(values.reduce((total, value) => total + value, 0)).toBe(5);
    tracker.end(taskKey);
  });

  it('uses only a resolved model on the chart node, including a provider-reported model over a request', () => {
    // risk: model accuracy — an agent definition or launch request is not proof of the model that actually ran
    const row = new RowFactory().create('provider-model:0', 'root');
    row.modelStatus = { model: 'gpt-6-luna', provider: 'codex', effort: 'max', source: 'requested' };
    const presenter = new ThreadAgentActivityPresenter();
    const mapper = new ThreadAgentActivityMapper({} as any);
    let projection = presenter.project(snapshot(1, [row]), 'root', at);
    expect(mapper.chartRoot(projection, 'root')?.children?.[0].model).toBeNull();

    row.modelStatus = { model: 'gpt-6.2-sol', provider: 'codex', effort: 'high', source: 'resolved', modelEvidence: 'provider' };
    projection = presenter.project(snapshot(2, [row]), 'root', at + 1_000);
    expect(mapper.chartRoot(projection, 'root')?.children?.[0].model).toBe('gpt-6.2-sol');
  });

  it('maps usage lookups to the actual chat thread instead of the chart row key', () => {
    // risk: thread isolation — jobId:taskIndex is a chart key, not the provider usage thread.
    const rootWorker = new RowFactory().create('job-1:0', 'root-chat', null, 'worker-chat');
    const child = new RowFactory().create('job-2:0', 'root-chat', rootWorker.key, 'child-chat');
    const presenter = new ThreadAgentActivityPresenter();
    const mapper = new ThreadAgentActivityMapper({} as any);
    const projection = presenter.project(snapshot(1, [rootWorker, child]), 'root-chat', at);
    const chart = mapper.chartRoot(projection, 'root-chat')!;

    expect(chart).toMatchObject({ id: 'chat:root-chat', usageThreadId: 'root-chat' });
    expect(chart.children?.[0]).toMatchObject({ id: 'job-1:0', usageThreadId: 'worker-chat' });
    expect(chart.children?.[0].children?.[0]).toMatchObject({ id: 'job-2:0', usageThreadId: 'child-chat' });
  });

  it('bins a recent first-observed count at the real last-action timestamp without blipping it', () => {
    // risk: recent work must not disappear when a popup opens, and must not become a live avatar burst
    vi.useFakeTimers();
    vi.setSystemTime(at);
    try {
      const actionAt = at - 8_000;
      const taskKey = 'recent#0';
      const tracker = new RunActivityTracker(
        { acquire: () => undefined, release: () => undefined },
        { inFlight: () => undefined, clearKey: () => undefined },
        () => actionAt,
        undefined,
        500,
        { spawnTaskKey: () => undefined, runAction: () => undefined, publishRow: () => undefined, clearTaskKey: () => undefined },
      );
      tracker.begin(taskKey);
      for (let index = 0; index < 6; index++) tracker.recordAction(taskKey, 'request_start');

      const row = new RowFactory().create('recent:0', 'root');
      row.actionCount = tracker.actionCount(taskKey);
      row.lastAction = tracker.lastAction(taskKey);
      const initial = snapshot(1, [row]);
      const presenter = new ThreadAgentActivityPresenter();
      const mapper = new ThreadAgentActivityMapper({} as any);
      const buckets = new WorkerChartActivityBuckets();
      const projection = presenter.project(initial, 'root', at);
      const chart = mapper.chartRoot(projection, 'root')!;
      const values = buckets.values(chart.children?.[0].activity, at);
      const blips: string[] = [];
      const scheduler = new ThreadAgentActivitySnapshotScheduler(initial, {
        publish: () => undefined,
        actionBlips: agentKeys => blips.push(...agentKeys),
      });

      scheduler.observe(initial, 'root');
      vi.advanceTimersByTime(1_000);

      expect(row.actionCount).toBe(6);
      expect(row.lastAction?.at).toBe(new Date(actionAt).toISOString());
      expect(values.reduce((total, value) => total + value, 0)).toBe(6);
      expect(values[41]).toBe(6);
      expect(values[43]).toBe(0);
      expect(blips).toEqual([]);
      scheduler.dispose();
      tracker.end(taskKey);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a first-observed count with no last-action timestamp as a silent baseline', () => {
    // risk: activity accuracy — undated cumulative history must not appear as a fresh spike when a popup opens
    const row = new RowFactory().create('undated:0', 'root');
    row.actionCount = 6;
    const presenter = new ThreadAgentActivityPresenter();
    const mapper = new ThreadAgentActivityMapper({} as any);
    const buckets = new WorkerChartActivityBuckets();
    const chart = mapper.chartRoot(presenter.project(snapshot(1, [row]), 'root', at), 'root')!;

    expect(buckets.values(chart.children?.[0].activity, at).reduce((total, value) => total + value, 0)).toBe(0);
  });

  it('does not re-bin a first-observed count after switching thread scope and back', () => {
    // risk: activity accuracy — every chat switch would otherwise add the full cumulative count again
    const factory = new RowFactory();
    const row = factory.create('scoped:0', 'root');
    row.actionCount = 4;
    row.lastAction = { kind: 'tool', label: 'shell', at: new Date(at - 5_000).toISOString() };
    const other = factory.create('other:0', 'other-chat');
    const presenter = new ThreadAgentActivityPresenter();
    const mapper = new ThreadAgentActivityMapper({} as any);
    const buckets = new WorkerChartActivityBuckets();
    const total = (projection: ReturnType<ThreadAgentActivityPresenter['project']>, now: number): number =>
      buckets.values(mapper.chartRoot(projection, 'root')!.children?.[0].activity, now).reduce((sum, value) => sum + value, 0);

    expect(total(presenter.project(snapshot(1, [row, other]), 'root', at), at)).toBe(4);
    presenter.project(snapshot(2, [row, other]), 'other-chat', at + 1_000);
    const back = presenter.project(snapshot(3, [row, other]), 'root', at + 2_000);
    expect(total(back, at + 2_000)).toBe(4);

    // Two more actions while the popup showed another chat: only that delta is new.
    row.actionCount = 6;
    row.lastAction = { kind: 'tool', label: 'shell', at: new Date(at + 2_500).toISOString() };
    presenter.project(snapshot(4, [row, other]), 'other-chat', at + 2_600);
    const later = presenter.project(snapshot(5, [row, other]), 'root', at + 3_000);
    const values = buckets.values(mapper.chartRoot(later, 'root')!.children?.[0].activity, at + 3_000);

    expect(values.reduce((sum, value) => sum + value, 0)).toBe(6);
    expect(values.filter(value => value === 4)).toHaveLength(1);
  });

  it('treats a stale first-observed count as baseline and counts only subsequent deltas', () => {
    // risk: an idle worker's old cumulative history must not create a false spike on popup open or reload
    vi.useFakeTimers();
    vi.setSystemTime(at);
    try {
      const row = new RowFactory().create('stale:0', 'root');
      row.actionCount = 500;
      row.lastActivityAt = new Date(at).toISOString();
      row.lastAction = {
        kind: 'tool', label: 'shell',
        at: new Date(at - ThreadAgentActivityPresenter.activityWindowMs - 1_000).toISOString(),
      };
      const initial = snapshot(1, [row]);
      const presenter = new ThreadAgentActivityPresenter();
      const mapper = new ThreadAgentActivityMapper({} as any);
      const buckets = new WorkerChartActivityBuckets();
      const initialProjection = presenter.project(initial, 'root', at);
      const initialChart = mapper.chartRoot(initialProjection, 'root')!;
      const blips: string[] = [];
      const scheduler = new ThreadAgentActivitySnapshotScheduler(initial, {
        publish: () => undefined,
        actionBlips: agentKeys => blips.push(...agentKeys),
      });

      scheduler.observe(initial, 'root');
      vi.advanceTimersByTime(1_000);
      expect(buckets.values(initialChart.children?.[0].activity, at).reduce((total, value) => total + value, 0)).toBe(0);
      expect(blips).toEqual([]);

      row.actionCount = 502;
      row.lastAction = { kind: 'tool', label: 'shell', at: new Date(at + 1_000).toISOString() };
      const next = snapshot(2, [row]);
      const nextProjection = presenter.project(next, 'root', at + 2_000);
      const nextChart = mapper.chartRoot(nextProjection, 'root')!;
      scheduler.observe(next, 'root');
      vi.advanceTimersByTime(1_000);

      const nextValues = buckets.values(nextChart.children?.[0].activity, at + 2_000);
      expect(nextValues.reduce((total, value) => total + value, 0)).toBe(2);
      expect(nextValues[43]).toBe(2);
      expect(blips).toEqual(['stale:0', 'stale:0']);
      scheduler.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the live snapshot count and exact last-action label, then goes quiet when idle', () => {
    // risk: chat status must show the actual run count and safe current-action label
    const row = new RowFactory().create('status:0', 'root');
    row.actionCount = 500;
    row.lastAction = { kind: 'tool', label: 'Bash', at: new Date(at).toISOString() };
    const presenter = new ThreadAgentActivityPresenter();
    const mapper = new ThreadAgentActivityMapper({} as any);
    const active = presenter.project(snapshot(1, [row]), 'root', at);

    expect(mapper.runningActionStatus(active)).toEqual({ running: true, count: 500, label: 'Bash' });

    const idleRow = { ...row, state: 'parked' as const };
    const idle = presenter.project(snapshot(2, [idleRow]), 'root', at + 1_000);
    expect(mapper.runningActionStatus(idle)).toEqual({ running: false, count: 0, label: null });
  });

  it('keeps finished child actions in the running thread count until the remaining worker finishes', () => {
    // risk: the visible current-run count must never drop as individual children finish
    const factory = new RowFactory();
    const manager = factory.create('manager:0', 'root');
    const child = factory.create('child:0', 'root', manager.key);
    manager.actionCount = 2;
    child.actionCount = 5;
    child.lastAction = { kind: 'tool', label: 'Bash', at: new Date(at).toISOString() };
    const presenter = new ThreadAgentActivityPresenter();
    const mapper = new ThreadAgentActivityMapper({} as any);
    const first = presenter.project(snapshot(1, [manager, child]), 'root', at);
    expect(mapper.runningActionStatus(first).count).toBe(7);

    const childFinished = { ...child, state: 'done' as const };
    const second = presenter.project(snapshot(2, [manager, childFinished]), 'root', at + 1_000);
    expect(mapper.runningActionStatus(second)).toMatchObject({ running: true, count: 7 });
  });

  it('coalesces worker activity while publishing cross-chat active membership changes immediately', () => {
    // risk: renderer throttling must retain action deltas without leaving the global active count stale.
    vi.useFakeTimers();
    try {
      const factory = new RowFactory();
      const rows = Array.from({ length: 300 }, (_, index) => factory.create(`scheduled:${index}`, 'root'));
      const initial = snapshot(1, rows);
      let shown = initial;
      let clock = 0;
      let snapshotPublishes = 0;
      let clockTicks = 0;
      const scheduler = new ThreadAgentActivitySnapshotScheduler(initial, {
        publish: (next, at) => { shown = next; clock = at; snapshotPublishes++; },
        tick: at => { clock = at; clockTicks++; },
      });
      scheduler.observe(initial, 'root');
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(1_000);
      expect(snapshotPublishes).toBe(1);
      expect(clockTicks).toBe(1);

      const four = snapshot(2, initial.rows.map(row => row.key === 'scheduled:0' ? { ...row, actionCount: 4 } : row));
      scheduler.observe(four, 'root');
      vi.advanceTimersByTime(500);
      const seven = snapshot(3, initial.rows.map(row => row.key === 'scheduled:0' ? { ...row, actionCount: 7 } : row));
      scheduler.observe(seven, 'root');
      expect(shown.rows.find(row => row.key === 'scheduled:0')?.actionCount).toBe(0);

      vi.advanceTimersByTime(500);
      expect(shown.rows.find(row => row.key === 'scheduled:0')?.actionCount).toBe(7);
      expect(snapshotPublishes).toBe(2);

      const idle = snapshot(4, initial.rows.map(row => ({ ...row, state: 'parked' as const, actionCount: row.key === 'scheduled:0' ? 507 : 0 })));
      scheduler.observe(idle, 'root');
      expect(shown.rows.find(row => row.key === 'scheduled:0')?.actionCount).toBe(507);
      expect(snapshotPublishes).toBe(3);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(50_000);
      expect(vi.getTimerCount()).toBe(1);
      const idleClock = clock;
      const unrelated = new RowFactory().create('unrelated:0', 'another-root');
      scheduler.observe(snapshot(5, [...idle.rows.map(row => ({ ...row })), unrelated]), 'root');
      vi.advanceTimersByTime(2_000);
      expect(shown.version).toBe(5);
      expect(clock).toBeGreaterThan(idleClock);
      scheduler.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('queues one worker-chart avatar blip per action-count delta and none for a zero-delta idle row', () => {
    // risk: avatars must reflect every real action without faking activity for idle agents
    vi.useFakeTimers();
    try {
      const factory = new RowFactory();
      const working = factory.create('active:0', 'root');
      const stopping = factory.create('stopping:0', 'root');
      const idle = factory.create('idle:0', 'root');
      stopping.actionCount = 0;
      idle.state = 'parked';
      const initial = snapshot(1, [working, stopping, idle]);
      const blips: string[] = [];
      let shown = initial;
      const scheduler = new ThreadAgentActivitySnapshotScheduler(initial, {
        publish: next => { shown = next; },
        actionBlips: agentKeys => blips.push(...agentKeys),
      });

      scheduler.observe(initial, 'root');
      vi.advanceTimersByTime(500);
      expect(blips).toEqual([]);

      const burst = snapshot(2, initial.rows.map(row => row.key === 'active:0'
        ? { ...row, actionCount: 10_000 }
        : row.key === 'stopping:0' ? { ...row, actionCount: 100 } : row));
      scheduler.observe(burst, 'root');
      vi.advanceTimersByTime(100);
      const stopped = snapshot(3, burst.rows.map(row => row.key === 'stopping:0' ? { ...row, state: 'done' as const } : row));
      scheduler.observe(stopped, 'root');
      vi.advanceTimersByTime(900);
      expect(blips.filter(key => key === 'active:0')).toHaveLength(10);
      expect(blips.filter(key => key === 'stopping:0')).toHaveLength(1);
      expect(blips.filter(key => key === 'idle:0')).toHaveLength(0);
      expect(shown.rows.find(row => row.key === 'active:0')?.actionCount).toBe(10_000);
      expect(shown.rows.find(row => row.key === 'stopping:0')?.actionCount).toBe(100);

      vi.advanceTimersByTime(5_000);
      expect(blips.filter(key => key === 'active:0')).toHaveLength(10);
      expect(blips.filter(key => key === 'stopping:0')).toHaveLength(1);
      scheduler.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves source states without turning an agent-owned blocker into user attention', () => {
    // risk: status accuracy — a blocker remains in the agent's history but must not stay on the user's Needs-you chart.
    const states: AgentStateRow['state'][] = ['working', 'queued', 'quiet', 'parked', 'blocked', 'failed', 'lost', 'stopped', 'done'];
    const rows = states.map((state, index) => {
      const row = new RowFactory().create(`state-${ index }:0`, 'root');
      row.state = state;
      return row;
    });
    const projection = new ThreadAgentActivityPresenter().project(snapshot(1, rows), 'root', at);

    expect(projection.agents.map(agent => agent.state)).toEqual(states);
    expect(projection.agents.map(agent => agent.urgency)).toEqual(['normal', 'normal', 'normal', 'normal', 'normal', 'failed', 'normal', 'normal', 'normal']);
  });

  it('prioritizes only pending decisions tied to an in-scope agent thread or explicit owner link', () => {
    // risk: urgent status from another chat or an expired/resolved decision
    const linked = new RowFactory().create('linked:0', 'root');
    linked.threadId = 'agent-tab';
    linked.decisionIds = ['owner-decision', 'expired-decision'];
    const unlinked = new RowFactory().create('unlinked:0', 'root');
    const decision = (id: string, conversationId: string, status: 'pending' | 'expired', expiresAt = at + 60_000) => ({
      id, conversationId, channel: 'agent', title: id, kind: 'question' as const, status, createdAt: at - 1_000, expiresAt,
    });
    const decisions = [
      decision('owner-decision', 'root', 'pending'),
      decision('agent-thread-decision', 'agent-tab', 'pending'),
      decision('foreign-decision', 'other-root', 'pending'),
      decision('expired-decision', 'root', 'expired', at),
    ];
    const projection = new ThreadAgentActivityPresenter().project(snapshot(1, [linked, unlinked]), 'root', at, decisions);

    expect(projection.openDecisionIds).toEqual(['owner-decision', 'agent-thread-decision']);
    expect(projection.agents.find(agent => agent.row.key === 'linked:0')?.urgency).toBe('needs-you');
    expect(projection.agents.find(agent => agent.row.key === 'unlinked:0')?.urgency).toBe('normal');
  });

  it('does not mark a lane Needs you while its open question is held by an agent', () => {
    // risk: a routed agent question must not become a false human blocker.
    const row = new RowFactory().create('held:0', 'root');
    row.threadId = 'agent-tab';
    row.decisionIds = ['agent-held-question'];
    const question: DecisionRecord = {
      id: 'agent-held-question', conversationId: 'agent-tab', channel: 'agent', kind: 'question', status: 'pending', attention: 'active',
      title: 'Choose?', createdAt: at - 1_000, expiresAt: at + 60_000,
      questions: [{ question: 'Which?', options: [{ label: 'A' }] }],
      route: {
        authority: 'any', holderIndex: 0, holderSince: at - 500, history: [],
        chain: [
          { kind: 'agent', threadId: 'agent-tab', channel: 'agent', agentId: 'worker' },
          { kind: 'human', threadId: 'root', channel: 'sulla-desktop', agentId: 'human' },
        ],
      },
    };
    const projection = new ThreadAgentActivityPresenter().project(snapshot(1, [row]), 'root', at, [question]);

    expect(projection.openDecisionIds).toEqual(['agent-held-question']);
    expect(projection.agents[0].urgency).toBe('normal');

    const humanHeld = new ThreadAgentActivityPresenter().project(snapshot(1, [row]), 'root', at, [{
      ...question, route: { ...question.route!, holderIndex: 1 },
    }]);
    expect(humanHeld.agents[0].urgency).toBe('needs-you');
  });

  it('clears chart attention after human or agent answers and finalized decisions, even after rehydrating a blocked row', () => {
    // risk: status accuracy — a settled decision and an old persisted blocker must not leave an exclamation marker.
    const row = new RowFactory().create('blocked:0', 'root');
    row.threadId = 'agent-tab';
    row.state = 'blocked';
    const openQuestion: DecisionRecord = {
      id: 'question-1', conversationId: 'agent-tab', channel: 'agent', kind: 'question', status: 'pending', attention: 'active',
      title: 'Choose?', createdAt: at - 1_000, expiresAt: at + 60_000,
      questions: [{ question: 'Which?', options: [{ label: 'A' }] }],
    };
    const mapper = new ThreadAgentActivityMapper({} as any);
    const presenter = new ThreadAgentActivityPresenter();
    const originalSnapshot = snapshot(1, [row]);
    const open = presenter.project(originalSnapshot, 'root', at, [openQuestion]);
    expect(open.agents[0].urgency).toBe('needs-you');
    expect(mapper.chartRoot(open, 'root')?.children?.[0].state).toBe('needs-you');

    const humanAnswered: DecisionRecord = {
      ...openQuestion, status: 'answered', attention: 'answered', answeredBy: { kind: 'human' },
      answers: [{ question: 'Which?', selected: ['A'] }],
    };
    const afterHuman = presenter.project(originalSnapshot, 'root', at, [humanAnswered]);
    expect(afterHuman.openDecisionIds).toEqual([]);
    expect(afterHuman.agents[0].urgency).toBe('normal');
    expect(mapper.chartRoot(afterHuman, 'root')?.children?.[0].state).toBe('parked');

    const agentAnswered: DecisionRecord = {
      ...openQuestion, status: 'answered', attention: 'answered', answeredBy: { kind: 'agent', threadId: 'agent-tab', agentId: 'product-owner' },
      answers: [{ question: 'Which?', selected: ['A'] }],
    };
    const rehydrated = new ThreadAgentActivityPresenter().project(snapshot(1, [row]), 'root', at, [agentAnswered]);
    expect(rehydrated.agents[0].urgency).toBe('normal');
    expect(mapper.chartRoot(rehydrated, 'root')?.children?.[0].state).toBe('parked');

    const finalized: DecisionRecord = {
      id: 'approval-1', conversationId: 'agent-tab', channel: 'agent', kind: 'approval', status: 'approved',
      title: 'Approve?', createdAt: at - 500, expiresAt: at + 60_000,
    };
    const afterFinalize = new ThreadAgentActivityPresenter().project(snapshot(1, [row]), 'root', at, [finalized]);
    expect(afterFinalize.agents[0].urgency).toBe('normal');

    const newQuestion: DecisionRecord = { ...openQuestion, id: 'question-2', createdAt: at };
    const reopened = presenter.project(originalSnapshot, 'root', at, [humanAnswered, newQuestion]);
    expect(reopened.openDecisionIds).toEqual(['question-2']);
    expect(reopened.agents[0].urgency).toBe('needs-you');
  });
});

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// The chat's activity projections in messages/sideDock (used by the status line,
// Find chat and result cards; the side drawer that first used them is gone).
import { describe, expect, it } from 'vitest';

import { ActivityBinProjector, ActivityTrail, chatDecisions, ciStateOf, groupResults, laneStep } from '@pkg/pages/chat/messages/sideDock';

const NOW = Date.now();
const row = (key: string, state: string, extra: Record<string, unknown> = {}): any => ({
  key,
  jobId:              key.split(':')[0],
  taskIndex:          0,
  parentJobId:        null,
  parentTaskIndex:    null,
  rootThreadId:       'thread-1',
  threadId:           `t-${ key }`,
  depth:              0,
  agentId:            'codex-luna-worker',
  label:              'Fix · FE #1358 deep-link scan',
  visibility:         'hidden',
  state,
  stateReason:        null,
  killedByHuman:      false,
  waitingOnChildren:  0,
  startedAt:          new Date(NOW - 134_000).toISOString(),
  endedAt:            state === 'done' ? new Date(NOW - 60_000).toISOString() : null,
  lastActivityAt:     new Date(NOW - 5_000).toISOString(),
  lastCheckinAt:      null,
  lastCheckinSummary: 'running pnpm test',
  canMessage:         true,
  canStop:            true,
  canOpen:            true,
  ...extra,
});
const result = (id: string, item: Record<string, unknown>): any => ({ id, kind: 'proactive', createdAt: NOW, headline: '', body: '', result: { items: [{ jobId: id, taskIndex: 0, label: id, status: 'completed', purpose: 'fix', verdict: 'Done', tone: 'ok', outcome: 'done', report: '', ...item }] } });

describe('decisions', () => {
  it('lists this chat\'s open ones first', () => {
    const records: any[] = [
      { id: 'q-a', conversationId: 'thread-1', channel: 'c', title: 'Chat roles?', kind: 'question', status: 'answered', createdAt: 2, expiresAt: 3, answers: [{ question: 'Chat roles?', selected: ['DMs for everyone'] }] },
      { id: 'q-b', conversationId: 'thread-1', channel: 'c', title: 'Rate timing?', kind: 'question', status: 'pending', createdAt: 1, expiresAt: NOW + 600_000 },
      { id: 'q-c', conversationId: 'other', channel: 'c', title: 'Elsewhere', kind: 'question', status: 'pending', createdAt: 5, expiresAt: 6 },
    ];
    const mine = chatDecisions(records, ['thread-1']);
    expect(mine.map(r => r.id)).toEqual(['q-b', 'q-a']);
  });
});

describe('results by outcome and kind of work', () => {
  // risk: every card landed in "Other results" (the classifier fell back) and a re-delivered card showed twice
  it('puts failures first, then groups by the task label, one card per job', () => {
    const groups = groupResults([
      result('merged', { merges: [{ pr: '#4339', sha: 'f60ddf0' }] }),
      result('failed', { status: 'error', tone: 'bad', problem: 'test timed out' }),
      result('j-fix', { label: 'Fix · #4350 chat grants', purpose: 'other' }),
      result('j-fix', { label: 'Fix · #4350 chat grants', purpose: 'other', outcome: 'second delivery' }),
      result('j-rev', { label: 'Re-check · Astra FE #1358', purpose: 'other' }),
      result('j-odd', { label: 'Something else', purpose: 'other' }),
      { id: 'pin', kind: 'sulla', createdAt: 0, text: 'Freeze the rate when time is approved', pinned: true } as any,
    ]);
    expect(groups.needsAction.map(e => e.item.jobId)).toEqual(['failed']);
    expect(groups.sections.map(s => [s.key, s.items.map(e => e.item.jobId)])).toEqual([
      ['shipped', ['merged']], ['reviews', ['j-rev']], ['fixes', ['j-fix']], ['other', ['j-odd']],
    ]);
    expect(groups.sections.find(s => s.key === 'fixes')!.items[0].item.outcome).toBe('second delivery');
    expect(groups.pinned[0].text).toBe('Freeze the rate when time is approved');
  });
});

describe('a failure that was retried', () => {
  // risk: two reviews blocked at 17:17 stayed under Needs action after their retries finished at 17:23
  it('no longer needs action once a later run of the same task finished', () => {
    const groups = groupResults([
      result('j-a', { label: 'Review · Astra #4350 re-review', status: 'blocked', tone: 'warn' }),
      result('j-b', { label: 'Review · Astra #4352 review', status: 'blocked', tone: 'warn' }),
      result('j-a2', { label: 'Review · Astra #4350 re-review (retry)', followUpOf: { jobId: 'j-a', taskIndex: 0 } }),
    ]);
    expect(groups.needsAction.map(e => e.item.jobId)).toEqual(['j-b']);
  });
  // risk: "Review · Astra #4352 round 2" stayed under Needs action after its "(final)" rerun finished
  it('a "(final)" rerun settles it too', () => {
    const groups = groupResults([
      result('j-a', { label: 'Review · Astra #4352 round 2', status: 'blocked', tone: 'warn' }),
      result('j-a2', { label: 'Review · Astra #4352 round 2 (final)', followUpOf: { jobId: 'j-a', taskIndex: 0 } }),
    ]);
    expect(groups.needsAction).toEqual([]);
  });
});

describe('the lane step and activity meter', () => {
  it('says what the agent is doing now, and a stalled agent reads flat', () => {
    expect(laneStep(row('j:0', 'working', { toolInFlight: { name: 'pnpm test', since: new Date(NOW - 120_000).toISOString() } }), NOW)).toContain('pnpm test');
    expect(laneStep(row('j:0', 'quiet', { lastActivityAt: new Date(NOW - 7 * 60_000).toISOString(), lastCheckinSummary: 'Design set' }), NOW)).toBe('No output for 7m · last: Design set');
    expect(laneStep(row('j:0', 'quiet', { runtimeAlive: true, lastActivityAt: new Date(NOW - 7 * 60_000).toISOString(), lastCheckinSummary: null }), NOW)).toBe('Quiet 7m · still running');
    // risk: a 40-character commit hash filled the lane's step line
    expect(laneStep(row('j:0', 'working', { lastCheckinSummary: 'Pushed fix commit bb3f01443952aea49f2eff28109f09d6a7954975 to the branch' }), NOW)).toBe('Pushed fix commit bb3f014 to the branch');
    const trail = new ActivityTrail();
    const binProjector = new ActivityBinProjector();
    const activityRow = row('j:0', 'working', { actionCount: 0 });
    trail.record([activityRow], NOW - 50_000);
    activityRow.actionCount = 4;
    trail.record([activityRow], NOW - 25_000);
    activityRow.lastActivityAt = new Date(NOW - 1_000).toISOString();
    trail.record([activityRow], NOW - 10_000);
    activityRow.actionCount = 7;
    trail.record([activityRow], NOW);
    trail.record([activityRow], NOW);
    const samples = trail.samples('j:0');
    const bins = binProjector.values(samples, NOW);
    expect(samples.map(sample => sample.count)).toEqual([4, 3]);
    expect(bins[22]).toBe(4);
    expect(bins[23]).toBe(3);
    expect(bins.reduce((a, b) => a + b, 0)).toBe(7);
    expect(binProjector.values([], NOW).every(n => n === 0)).toBe(true);

    const burstTrail = new ActivityTrail();
    const burst = row('burst:0', 'working', { actionCount: 0 });
    burstTrail.record([burst], NOW - 1_000);
    burst.actionCount = 500;
    burstTrail.record([burst], NOW);
    const burstBins = binProjector.values(burstTrail.samples('burst:0'), NOW);
    expect(burstBins[23]).toBe(500);
    expect(burstBins.reduce((total, count) => total + count, 0)).toBe(500);

    const idleTrail = new ActivityTrail();
    idleTrail.record([row('idle:0', 'quiet', { actionCount: 0 })], NOW);
    expect(binProjector.values(idleTrail.samples('idle:0'), NOW).reduce((total, count) => total + count, 0)).toBe(0);
  });
});

describe('where an open PR\'s checks stand', () => {
  // risk: the user could not tell work was merged and waiting on GitHub
  it('shows checks running while an agent waits on GitHub for that PR, else what the result recorded', () => {
    const waiting = row('j9:0', 'parked', { label: 'Fix · #4351 round 3', waitReason: 'CI full-tests running on ee7ae6f', wakeAt: new Date(NOW + 5 * 60_000).toISOString() });
    const item: any = { label: 'Fix · #4351 rate lock', change: { pr: '#4351' } };
    expect(ciStateOf(item, [waiting], NOW)).toEqual({ text: 'checks running · next look in 5m', tone: 'run' });
    expect(ciStateOf({ ...item, checks: [{ name: 'a', passed: true }, { name: 'b', passed: false }] }, [], NOW)).toEqual({ text: '1 of 2 checks failed', tone: 'bad' });
    expect(ciStateOf({ label: 'Review · Astra' } as any, [waiting], NOW)).toBeNull();
  });
});

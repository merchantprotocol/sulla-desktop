// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import {
  activityAge,
  deriveThreadActivity,
  formatCountdown,
  formatElapsed,
  parkedActivity,
  waitTarget,
} from '@pkg/pages/chat/messages/threadActivity';
import { isChatTabActivitySnapshot } from '@pkg/shared/ChatTabActivity';

const row = (state: string, extra: Record<string, unknown> = {}) => ({
  key:                `job:${ state }`,
  label:              `${ state } agent`,
  state,
  waitingOnChildren:  0,
  lastActivityAt:     '2026-11-14T20:00:00Z',
  lastCheckinSummary: null,
  stateReason:        null,
  ...extra,
}) as any;
const base = { running: false, messages: [], agents: [], heartbeatMinutes: null };

describe('countdown and elapsed formatters (BI-2)', () => {
  it('formats positive countdowns cleanly across seconds, minutes, and hours', () => {
    expect(formatCountdown(500, 'waking now…')).toEqual({ text: '1s', expired: false });
    expect(formatCountdown(14_000, 'waking now…')).toEqual({ text: '14s', expired: false });
    expect(formatCountdown(134_000, 'waking now…')).toEqual({ text: '2m 14s', expired: false });
    expect(formatCountdown(702_000, 'checking now…')).toEqual({ text: '11m 42s', expired: false });
    expect(formatCountdown(3_660_000, 'checking now…')).toEqual({ text: '1h 01m', expired: false });
  });

  it('never renders negative countdowns when deadline is reached or in the past', () => {
    expect(formatCountdown(0, 'waking now…')).toEqual({ text: 'waking now…', expired: true });
    expect(formatCountdown(-64_000, 'waking now…')).toEqual({ text: 'waking now…', expired: true });
    expect(formatCountdown(-500, 'checking now…')).toEqual({ text: 'checking now…', expired: true });
    expect(formatCountdown(Number.NaN, 'checking now…')).toEqual({ text: 'checking now…', expired: true });
  });

  it('formats elapsed durations compactly without negatives', () => {
    expect(formatElapsed(-5_000)).toBe('0s');
    expect(formatElapsed(14_000)).toBe('14s');
    expect(formatElapsed(125_000)).toBe('2m 05s');
    expect(formatElapsed(3_900_000)).toBe('1h 05m');
  });
});

describe('a chat thread always says what it is doing', () => {
  // risk: the main thread looked identical whether Sulla was busy, waiting, monitoring or idle
  it('is idle only when nothing runs, waits or is scheduled (T2-5)', () => {
    const idle = deriveThreadActivity(base);
    expect(idle.state).toBe('idle');
    expect(idle.countdown).toBeNull();
    expect(deriveThreadActivity({
      ...base,
      heartbeat: { enabled: false, intervalMinutes: 15, nextAt: Date.now() + 60_000 },
    }).state).toBe('idle');
    expect(deriveThreadActivity({
      ...base,
      heartbeat: { enabled: true, intervalMinutes: 15, paused: true, nextAt: Date.now() + 60_000 },
    }).state).toBe('idle');
  });

  it('shows working while a turn runs, even before any agent exists (T2-1)', () => {
    expect(deriveThreadActivity({ ...base, running: true })).toMatchObject({
      state: 'working',
      lead:  'Working',
      parts: ['Sulla is replying'],
    });
  });

  it('shows working for live background agents after the turn ended (T2-1)', () => {
    const now = Date.parse('2026-11-14T20:00:48Z');
    const a = deriveThreadActivity({
      ...base,
      now,
      agents: [row('working', { label: 'Coding Manager', startedAt: '2026-11-14T20:00:00Z', lastCheckinSummary: 'Running vitest' }), row('done')],
    });
    expect(a.state).toBe('working');
    expect(a.lead).toBe('Working');
    expect(a.parts[0]).toBe('1 agent running');
    expect(a.detail).toContain('Coding Manager');
    expect(a.detail).toContain('Running vitest');
    expect(a.countdown).toEqual({ text: '48s', expired: false, kind: 'working' });
  });

  it('derives monitoring when heartbeat is armed with zero active/waiting agents (T2-4)', () => {
    const now = 1_700_000_000_000;
    const legacy = deriveThreadActivity({ ...base, heartbeatMinutes: 20, now });
    expect(legacy).toMatchObject({
      state:  'monitoring',
      lead:   'Monitoring',
      detail: 'Heartbeat every 20m',
    });

    const live = deriveThreadActivity({
      ...base,
      now,
      heartbeat:    { enabled: true, intervalMinutes: 15, nextAt: now + 702_000 },
      statusReport: 'Track 1 PR ready; awaiting mockup pick',
    });
    expect(live).toMatchObject({
      state:        'monitoring',
      lead:         'Monitoring',
      detail:       'Heartbeat every 15m',
      countdown:    { text: 'next check in 11m 42s', expired: false, kind: 'monitoring' },
      statusReport: 'Track 1 PR ready; awaiting mockup pick',
    });

    const due = deriveThreadActivity({
      ...base,
      now,
      heartbeat: { enabled: true, intervalMinutes: 15, nextAt: now - 5_000 },
    });
    expect(due.countdown).toEqual({ text: 'checking now…', expired: true, kind: 'monitoring' });
  });

  // risk: a parked parent with child jobs and a timer looked stalled instead of monitored.
  it('shows a parked manager with a scheduled child wake as monitoring and keeps its latest check-in (T2-3)', () => {
    const now = 1_700_000_000_000;
    const manager = row('parked', {
      label:              'Coding Manager',
      waitingOnChildren:  2,
      lastCheckinSummary: 'PR #3801 review in progress',
    });
    const worker = row('working', { key: 'worker:0', parentJobId: 'job', parentTaskIndex: 0 });
    const a = deriveThreadActivity({
      ...base,
      now,
      agents:    [manager, worker],
      heartbeat: { enabled: true, intervalMinutes: 15, nextAt: now + 60_000 },
    });
    expect(a.state).toBe('monitoring');
    expect(a.detail).toContain('Coding Manager waiting on 2 agents');
    expect(a.detail).toContain('PR #3801 review in progress');
    expect(a.countdown).toEqual({ text: 'next wake in 1m 00s', expired: false, kind: 'monitoring' });
  });

  // risk: a worker re-parked after an empty turn waits on no one, yet the thread said "waiting on others"
  it('treats a parked agent with no children and no scheduled wake-up as idle', () => {
    const a = deriveThreadActivity({ ...base, agents: [row('parked')] });
    expect(a).toMatchObject({ state: 'idle', parts: ['1 agent idle, waiting for a message'] });
    expect(a.items).toEqual([]);
    expect(parkedActivity(row('parked')).detail).toBe('idle, waiting for a message');
  });

  it('still waits on a parked agent with live children or a scheduled wake-up', () => {
    expect(parkedActivity(row('parked', { waitingOnChildren: 2 }))).toEqual({ state: 'waiting', detail: 'waiting on 2 agents' });
    const timer = row('parked', { stateReason: 'scheduled wake-up' });
    expect(parkedActivity(timer)).toEqual({ state: 'waiting', detail: 'waiting on a scheduled wake-up' });
    expect(deriveThreadActivity({ ...base, agents: [timer, row('parked', { key: 'job:idle' })] })).toMatchObject({ state: 'waiting', parts: ['1 agent waiting on others'] });
  });

  // risk: a sub-agent's blocker is addressed to Sulla, yet the bar told the user "Needs you"
  // and showed the agent's progress summary instead of the blocker
  it('shows a blocked sub-agent as waiting on Sulla, with the blocker first', () => {
    const blocked = row('blocked', { label: 'Research · Astra tax-sync', lastCheckinSummary: 'Ten vendors researched.', stateReason: 'Need the Astra account login' });
    const a = deriveThreadActivity({ ...base, agents: [blocked] });

    expect(a.state).toBe('waiting');
    expect(a.items[0]).toMatchObject({ state: 'waiting', detail: 'waiting on Sulla: Need the Astra account login' });
  });

  it('still says Needs you for a pending question even when a sub-agent is blocked', () => {
    const question = { id: 'q1', kind: 'tool_question', status: 'pending', createdAt: 1, questions: [{ header: 'Scope', question: 'Ship phase 1?' }] } as any;
    expect(deriveThreadActivity({ ...base, agents: [row('blocked', { stateReason: 'x' })], messages: [question] }).state).toBe('you');
  });

  // risk: a pending decision hid behind "working" while the user was the blocker
  it('puts an open question or approval ahead of everything else', () => {
    const question = { id: 'q1', kind: 'tool_question', status: 'pending', createdAt: 1, questions: [{ header: 'Merge', question: 'Merge now?' }] } as any;
    const a = deriveThreadActivity({ ...base, running: true, agents: [row('working')], messages: [question] });
    expect(a.state).toBe('you');
    expect(a.parts[0]).toBe('Merge: Merge now?');
  });

  it('ignores answered questions and decided approvals', () => {
    const done = [{ id: 'q', kind: 'tool_question', status: 'answered', questions: [] }, { id: 'a', kind: 'tool_approval', decision: 'approved' }] as any;
    expect(deriveThreadActivity({ ...base, messages: done }).state).toBe('idle');
  });

  it('flags a silent agent as stalled ahead of other work', () => {
    const a = deriveThreadActivity({ ...base, running: true, agents: [row('quiet'), row('working')] });
    expect(a.state).toBe('stalled');
  });

  // risk: one silent agent turned the whole line into "it may have stopped" while others worked
  it('says what else is still working when one agent goes silent', () => {
    const a = deriveThreadActivity({ ...base, agents: [row('quiet'), row('working', { key: 'job:w1' }), row('working', { key: 'job:w2' })] });
    expect(a).toMatchObject({ state: 'stalled', parts: ['1 agent stopped responding', '2 agents still working'] });
  });

  // risk: "Nothing needs you" with a red dot and "it may have stopped" for an agent that was still running
  it('a quiet agent that is still running reads as quiet, not stopped', () => {
    const now = Date.parse('2026-11-14T20:06:00Z');
    const lastActivityAt = new Date(now - 6 * 60_000).toISOString();
    const a = deriveThreadActivity({ ...base, now, agents: [row('quiet', { runtimeAlive: true, lastActivityAt })] });
    expect(a).toMatchObject({ state: 'quiet', lead: 'Quiet', parts: ['1 agent quiet', 'still running'] });
    expect(a.items[0].detail).toBe('quiet 6m · still running');
    const gone = deriveThreadActivity({ ...base, now, agents: [row('quiet', { runtimeAlive: false, lastActivityAt })] });
    expect(gone).toMatchObject({ state: 'stalled', parts: ['1 agent stopped responding'] });
    expect(gone.items[0].detail).toBe('no output for 6m · container gone');
    const alongside = deriveThreadActivity({ ...base, now, agents: [row('working', { key: 'job:w' }), row('quiet', { runtimeAlive: true, lastActivityAt })] });
    expect(alongside.state).toBe('working');
    expect(alongside.parts).toContain('1 quiet');
  });

  // risk: an agent in one long command read as idle filler text instead of what it is doing
  it('shows a long-running command instead of the last check-in', () => {
    const now = Date.parse('2026-11-14T20:07:00Z');
    const since = new Date(now - 7 * 60_000).toISOString();
    const a = deriveThreadActivity({ ...base, now, agents: [row('working', { lastCheckinSummary: 'QBO sandbox seeded', toolInFlight: { name: 'a command', since } })] });
    expect(a.items[0].detail).toBe('running a command for 7m');
  });

  it('formats ages compactly', () => {
    expect([activityAge(12_000), activityAge(240_000), activityAge(7_200_000)]).toEqual(['12s', '4m', '2h']);
  });

  it('validates monitoring state in ChatTabActivitySnapshot', () => {
    expect(isChatTabActivitySnapshot({ state: 'monitoring', detail: 'Heartbeat every 15m' })).toBe(true);
    expect(isChatTabActivitySnapshot({ state: 'bogus' })).toBe(false);
  });
});

describe('an agent waiting on GitHub (T2-2, BI-2, BI-3)', () => {
  // risk: lanes said "waiting on a scheduled wake-up" while the agent was really waiting for CI on a pushed fix
  const now = Date.UTC(2026, 10, 15, 18, 10, 0);
  const wakeSoon = new Date(now + 134_000).toISOString();
  const wakeLater = new Date(now + 420_000).toISOString();
  const ci = row('parked', { key: 'job:ci', stateReason: 'scheduled wake-up', waitReason: 'CI full-tests and full-pr-tests running on 391bf1f0123456789012345678901234567890ab', wakeAt: wakeSoon });
  const slow = row('parked', { key: 'job:slow', stateReason: 'scheduled wake-up', waitReason: 'one more window before reporting', wakeAt: wakeLater });

  it('says what it waits on and shows a live countdown to wakeAt', () => {
    expect(waitTarget(ci)).toBe('github');
    expect(waitTarget(slow)).toBe('other');
    expect(parkedActivity(ci).detail).toMatch(/^waiting on GitHub: CI full-tests and full-pr-tests running on 391bf1f · checks again /);

    const single = deriveThreadActivity({ ...base, now, agents: [ci] });
    expect(single.state).toBe('waiting');
    expect(single.detail).toBe('On GitHub: CI full-tests and full-pr-tests running on 391bf1f');
    expect(single.countdown).toEqual({ text: 'wakes in 2m 14s', expired: false, kind: 'waiting' });

    const expired = deriveThreadActivity({ ...base, now: now + 140_000, agents: [ci] });
    expect(expired.countdown).toEqual({ text: 'waking now…', expired: true, kind: 'waiting' });
  });

  it('picks the soonest wakeAt across 2+ parked children while preserving GitHub/other breakdown', () => {
    const activity = deriveThreadActivity({ ...base, now, agents: [slow, ci] });
    expect(activity.state).toBe('waiting');
    expect(activity.parts[0]).toBe('1 agent waiting on GitHub checks');
    expect(activity.parts[1]).toBe('1 agent waiting on other work');
    expect(activity.parts[2]).toMatch(/^next check /);
    expect(activity.countdown).toEqual({ text: 'wakes in 2m 14s', expired: false, kind: 'waiting' });
  });
});

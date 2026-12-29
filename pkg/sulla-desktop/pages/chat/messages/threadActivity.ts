// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatTabBrowserActivityState } from '@pkg/shared/ChatTabActivity';
import { AgentStallClassification } from '@pkg/shared/agentState/AgentStallClassification';
import type { AgentStateRow } from '@pkg/shared/agentState/AgentStateSnapshot';

import type { Message } from '../models/Message';

/**
 * What a chat thread is doing right now, so a thread never looks the same
 * whether Sulla is busy, waiting, monitoring, blocked on the user or idle.
 * Priority: needs you > stalled > working > quiet > waiting > monitoring > idle.
 * Quiet is an agent with no output lately whose container is still running;
 * stalled is one that stopped responding (or that we cannot see running).
 */
export type ThreadActivityState = 'you' | 'stalled' | 'working' | 'quiet' | 'waiting' | 'monitoring' | 'idle';

export interface ThreadActivityItem {
  state:  Exclude<ThreadActivityState, 'idle'>;
  title:  string;
  detail: string;
  /** Epoch ms of the item's latest activity, when known. */
  at?:    number;
  /** Agent row key or message id, so the UI can open the right thing. */
  ref:    { kind: 'agent'; key: string } | { kind: 'message'; id: string } | { kind: 'heartbeat' };
}

export interface ThreadActivityCountdown {
  text:    string;
  expired: boolean;
  kind:    'working' | 'waiting' | 'monitoring';
}

export interface ThreadActivity {
  state:            ThreadActivityState;
  lead:             string;
  parts:            string[];
  /** Concise single-line summary for the pinned status strip. */
  detail?:          string;
  /** Live countdown or elapsed badge for working, waiting, or monitoring states. */
  countdown?:       ThreadActivityCountdown | null;
  /** Latest parent AGENT_CONTINUE STATUS_REPORT surfaced in the pinned strip. */
  statusReport?:    string | null;
  items:            ThreadActivityItem[];
  /** Latest activity across the thread's running work, for the "last activity" age. */
  lastActivityAt?:  number;
  /** Browser status remains separate so an off-tab browser dot has its own color/state. */
  browserActivity?: ChatTabBrowserActivityState;
}

export interface ThreadActivityHeartbeatInput {
  enabled:         boolean;
  intervalMinutes: number | null;
  nextAt?:         number | null;
  paused?:         boolean;
}

export interface ThreadActivityInput {
  running:          boolean;
  messages:         readonly Message[];
  agents:           readonly AgentStateRow[];
  heartbeatMinutes: number | null;
  heartbeat?:       ThreadActivityHeartbeatInput | null;
  now?:             number;
  statusReport?:    string | null;
  browserActivity?: ChatTabBrowserActivityState;
}

const LEAD: Record<ThreadActivityState, string> = {
  you:        'Needs you',
  stalled:    'No progress',
  working:    'Working',
  quiet:      'Quiet',
  waiting:    'Waiting',
  monitoring: 'Monitoring',
  idle:       'Idle',
};

function plural(n: number, word: string): string {
  return `${ n } ${ word }${ n === 1 ? '' : 's' }`;
}

function shortenShas(text: string): string {
  return text.replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, '$1').trim();
}

/**
 * Formats a remaining duration into a compact tabular-nums countdown.
 * Deadlines at or past 0s return `{ text: zeroLabel, expired: true }` (never negative).
 */
export function formatCountdown(
  remainingMs: number,
  zeroLabel: 'waking now…' | 'checking now…',
): { text: string; expired: boolean } {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return { text: zeroLabel, expired: true };
  }
  const totalSeconds = Math.max(1, Math.floor(remainingMs / 1000));
  if (totalSeconds >= 3600) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    return { text: `${ hours }h ${ String(minutes).padStart(2, '0') }m`, expired: false };
  }
  if (totalSeconds >= 60) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return { text: `${ minutes }m ${ String(seconds).padStart(2, '0') }s`, expired: false };
  }
  return { text: `${ totalSeconds }s`, expired: false };
}

/** Formats a non-negative elapsed duration into a compact tabular-nums label. */
export function formatElapsed(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return '0s';
  const totalSeconds = Math.floor(elapsedMs / 1000);
  if (totalSeconds >= 3600) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    return `${ hours }h ${ String(minutes).padStart(2, '0') }m`;
  }
  if (totalSeconds >= 60) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${ minutes }m ${ String(seconds).padStart(2, '0') }s`;
  }
  return `${ totalSeconds }s`;
}

/**
 * A parked agent is only waiting while it has live children or a scheduled
 * wake-up. One re-parked after a turn that returned nothing waits on no one:
 * it sits idle until it is messaged or stopped.
 */
export function parkedActivity(row: AgentStateRow): { state: 'waiting' | 'idle'; detail: string } {
  if (row.waitingOnChildren > 0) return { state: 'waiting', detail: `waiting on ${ plural(row.waitingOnChildren, 'agent') }` };
  if (row.waitReason || row.wakeAt) return { state: 'waiting', detail: waitDetail(row) };
  if (row.stateReason) return { state: 'waiting', detail: `waiting on a ${ row.stateReason }` };
  return { state: 'idle', detail: 'idle, waiting for a message' };
}

/** Waits on something outside Sulla that GitHub runs: CI, tests, checks, builds, reviews on a PR. */
const GITHUB_WAIT = /\b(ci|checks?|tests?|shards?|workflows?|build(?: job)?|github|pull request|pr\s*#?\d+|full-(?:pr-)?tests)\b/i;

/** What a timer-parked agent waits on: GitHub's runs, or something else it named. */
export function waitTarget(row: AgentStateRow): 'github' | 'other' | null {
  if (row.state !== 'parked' || row.waitingOnChildren > 0 || !(row.waitReason || row.wakeAt)) return null;
  return row.waitReason && GITHUB_WAIT.test(row.waitReason) ? 'github' : 'other';
}

/** "waiting on GitHub: CI full-tests running on 391bf1f · checks again 12:12" */
export function waitDetail(row: AgentStateRow): string {
  const reason = shortenShas(row.waitReason ?? '');
  const wake = row.wakeAt ? ` · checks again ${ clockOf(row.wakeAt) }` : '';
  if (!reason) return `waiting${ wake ? ` until it checks again${ wake.replace(' · checks again', '') }` : '' }`;
  return `${ waitTarget(row) === 'github' ? 'waiting on GitHub' : 'waiting' }: ${ reason }${ wake }`;
}

function waitStripSummary(row: AgentStateRow): string {
  const reason = shortenShas(row.waitReason ?? '');
  if (!reason) return 'Waiting for scheduled check';
  return waitTarget(row) === 'github' ? `On GitHub: ${ reason }` : reason;
}

function clockOf(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/**
 * Every agent listed here was launched from this thread, so it raises its
 * blocker to Sulla, not to the user. Only pending questions and approvals
 * need the user. The blocker text leads: it is what explains the state.
 */
/** "running a command for 7m" once a single call has run a minute; it explains a long silence. */
export function runningDetail(row: AgentStateRow, now: number): string | undefined {
  const since = row.toolInFlight ? Date.parse(row.toolInFlight.since) : NaN;
  if (!Number.isFinite(since) || now - since < 60_000) return undefined;
  return `running ${ row.toolInFlight!.name } for ${ activityAge(now - since) }`;
}

export function blockedDetail(row: AgentStateRow): string {
  return `waiting on Sulla: ${ row.stateReason || row.lastCheckinSummary || 'reported a blocker' }`;
}

function resolveArmedHeartbeat(input: ThreadActivityInput): { intervalMinutes: number; nextAt: number | null } | null {
  if (input.heartbeat !== undefined) {
    const hb = input.heartbeat;
    if (!hb || !hb.enabled || hb.paused || !hb.intervalMinutes || hb.intervalMinutes <= 0) return null;
    const nextAt = typeof hb.nextAt === 'number' && Number.isFinite(hb.nextAt) ? hb.nextAt : null;
    return { intervalMinutes: hb.intervalMinutes, nextAt };
  }
  if (input.heartbeatMinutes && input.heartbeatMinutes > 0) {
    return { intervalMinutes: input.heartbeatMinutes, nextAt: null };
  }
  return null;
}

function agentItem(row: AgentStateRow, now: number): ThreadActivityItem | null {
  const at = Date.parse(row.lastActivityAt) || undefined;
  const ref = { kind: 'agent' as const, key: row.key };
  const said = row.lastCheckinSummary || row.stateReason || '';
  switch (row.state) {
  case 'working': case 'queued':
    return { state: 'working', title: row.label, detail: runningDetail(row, now) || said || (row.state === 'queued' ? 'starting' : 'working'), at, ref };
  case 'parked': {
    const parked = parkedActivity(row);
    return parked.state === 'waiting' ? { state: 'waiting', title: row.label, detail: parked.detail, at, ref } : null;
  }
  case 'quiet':
    return { state: AgentStallClassification.isStalled(row.state, row.runtimeAlive) ? 'stalled' : 'quiet', title: row.label, detail: quietDetail(row, now), at, ref };
  case 'blocked':
    return { state: 'waiting', title: row.label, detail: blockedDetail(row), at, ref };
  default:
    return null;
  }
}

function humanItems(messages: readonly Message[]): ThreadActivityItem[] {
  const items: ThreadActivityItem[] = [];
  for (const msg of messages) {
    if (msg.kind === 'tool_question' && msg.status === 'pending') {
      const first = msg.questions[0];
      items.push({ state: 'you', title: first?.header || 'Question', detail: msg.questions.length > 1 ? `${ msg.questions.length } questions to answer` : first?.question || 'waiting for your answer', at: msg.createdAt, ref: { kind: 'message', id: msg.id } });
    } else if (msg.kind === 'tool_approval' && msg.decision === 'pending') {
      items.push({ state: 'you', title: 'Approval', detail: msg.reason || msg.command, at: msg.createdAt, ref: { kind: 'message', id: msg.id } });
    }
  }
  return items;
}

export function deriveThreadActivity(input: ThreadActivityInput): ThreadActivity {
  const now = input.now ?? Date.now();
  const armedHeartbeat = resolveArmedHeartbeat(input);
  const rawReport = typeof input.statusReport === 'string' ? input.statusReport.trim() : '';

  const items: ThreadActivityItem[] = [
    ...humanItems(input.messages),
    ...input.agents.map(row => agentItem(row, now)).filter((item): item is ThreadActivityItem => item !== null),
  ];
  const has = (state: ThreadActivityState) => items.some(item => item.state === state);
  const count = (state: ThreadActivityState) => items.filter(item => item.state === state).length;
  const monitoredManagers = input.agents.filter(row => row.state === 'parked' && row.waitingOnChildren > 0);
  const nextWakeTimes = [
    ...input.agents
      .filter(row => row.state === 'parked' && row.wakeAt)
      .map(row => Date.parse(row.wakeAt!)),
    ...(armedHeartbeat?.nextAt != null ? [armedHeartbeat.nextAt] : []),
  ].filter(Number.isFinite);
  const nextWakeAt = nextWakeTimes.length ? Math.min(...nextWakeTimes) : undefined;

  let heartbeatCountdown: ThreadActivityCountdown | null = null;
  if (armedHeartbeat) {
    if (armedHeartbeat.nextAt !== null) {
      const cd = formatCountdown(armedHeartbeat.nextAt - now, 'checking now…');
      heartbeatCountdown = {
        text:    cd.expired ? cd.text : `next check in ${ cd.text }`,
        expired: cd.expired,
        kind:    'monitoring',
      };
    }
    items.push({
      state:  'monitoring',
      title:  'Thread Heartbeat',
      detail: heartbeatCountdown ? `every ${ armedHeartbeat.intervalMinutes }m · ${ heartbeatCountdown.text }` : `every ${ armedHeartbeat.intervalMinutes }m`,
      ref:    { kind: 'heartbeat' },
    });
  }

  const activity = items.map(item => item.at ?? 0).filter(Boolean);
  const lastActivityAt = activity.length ? Math.max(...activity) : undefined;

  let state: ThreadActivityState;
  let parts: string[];
  let detail: string;
  let countdown: ThreadActivityCountdown | null = null;

  if (has('you')) {
    state = 'you';
    parts = items.filter(item => item.state === 'you').map(item => `${ item.title }: ${ item.detail }`).slice(0, 2);
    detail = parts.join(' · ');
  } else if (has('stalled')) {
    state = 'stalled';
    // One silent agent must not hide the rest: say what else is still moving.
    const working = count('working');
    const waiting = items.filter(item => item.state === 'waiting' && item.ref.kind === 'agent').length;
    parts = [
      `${ plural(count('stalled'), 'agent') } stopped responding`,
      ...(working ? [`${ plural(working, 'agent') } still working`] : []),
      ...(waiting ? [`${ plural(waiting, 'agent') } waiting`] : []),
      ...(count('quiet') ? [`${ plural(count('quiet'), 'agent') } quiet`] : []),
    ];
    detail = parts.join(' · ');
  } else if (monitoredManagers.length > 0 && nextWakeAt !== undefined) {
    state = 'monitoring';
    const manager = monitoredManagers[0];
    const totalChildren = monitoredManagers.reduce((sum, row) => sum + Math.max(0, row.waitingOnChildren), 0);
    const latest = manager.lastCheckinSummary?.trim();
    detail = `${ manager.label } waiting on ${ plural(manager.waitingOnChildren, 'agent') }${ latest ? ` · Latest: ${ latest }` : '' }`;
    parts = [detail, ...(armedHeartbeat ? [`heartbeat every ${ armedHeartbeat.intervalMinutes } min`] : [])];
    const cd = formatCountdown(nextWakeAt - now, 'waking now…');
    countdown = {
      text:    cd.expired ? cd.text : `next wake in ${ cd.text }`,
      expired: cd.expired,
      kind:    'monitoring',
    };
    if (totalChildren > manager.waitingOnChildren) parts.push(`${ totalChildren } active descendants`);
  } else if (input.running || has('working')) {
    state = 'working';
    const workingCount = count('working');
    parts = [workingCount ? `${ plural(workingCount, 'agent') } running` : 'Sulla is replying'];
    const leadItem = items.find(item => item.state === 'working');
    if (leadItem) parts.push(leadItem.title);
    if (has('quiet')) parts.push(`${ count('quiet') } quiet`);
    const waiting = items.filter(item => item.state === 'waiting' && item.ref.kind === 'agent').length;
    if (waiting) parts.push(`${ plural(waiting, 'agent') } waiting`);

    if (workingCount === 1 && leadItem && !waiting && !has('quiet')) {
      const stepDetail = leadItem.detail && leadItem.detail !== 'working' ? leadItem.detail : '';
      detail = stepDetail ? `${ leadItem.title } · ${ stepDetail }` : leadItem.title;
    } else {
      detail = parts.join(' · ');
    }

    const activeRows = input.agents.filter(row => row.state === 'working' || row.state === 'queued');
    const starts = activeRows
      .map(row => Date.parse(row.toolInFlight?.since ?? row.startedAt ?? row.lastActivityAt))
      .filter(Number.isFinite);
    if (starts.length) {
      const earliest = Math.min(...starts);
      countdown = { text: formatElapsed(Math.max(0, now - earliest)), expired: false, kind: 'working' };
    }
  } else if (has('quiet')) {
    state = 'quiet';
    const waiting = items.filter(item => item.state === 'waiting' && item.ref.kind === 'agent').length;
    parts = [`${ plural(count('quiet'), 'agent') } quiet`, 'still running', ...(waiting ? [`${ plural(waiting, 'agent') } waiting`] : [])];
    detail = parts.join(' · ');
  } else if (has('waiting')) {
    state = 'waiting';
    const parked = input.agents.filter(row => row.state === 'parked' && parkedActivity(row).state === 'waiting');
    const blocked = input.agents.filter(row => row.state === 'blocked');
    const onGitHub = parked.filter(row => waitTarget(row) === 'github').length;
    const others = parked.length - onGitHub;
    parts = [
      ...(onGitHub ? [`${ plural(onGitHub, 'agent') } waiting on GitHub checks`] : []),
      ...(others ? [`${ plural(others, 'agent') } waiting on ${ onGitHub ? 'other work' : 'others' }`] : []),
      ...(blocked.length ? [`${ plural(blocked.length, 'agent') } waiting on Sulla`] : []),
    ];

    const timerParked = parked
      .filter(row => row.waitingOnChildren <= 0 && Boolean(row.waitReason || row.wakeAt))
      .map(row => ({ row, wakeMs: row.wakeAt ? Date.parse(row.wakeAt) : Number.POSITIVE_INFINITY }))
      .sort((a, b) => a.wakeMs - b.wakeMs);
    const soonestWake = timerParked.find(entry => Number.isFinite(entry.wakeMs))?.wakeMs;
    if (soonestWake !== undefined) {
      parts.push(`next check ${ clockOf(new Date(soonestWake).toISOString()) }`);
      const cd = formatCountdown(soonestWake - now, 'waking now…');
      countdown = {
        text:    cd.expired ? cd.text : `wakes in ${ cd.text }`,
        expired: cd.expired,
        kind:    'waiting',
      };
    }

    const childManagers = parked.filter(row => row.waitingOnChildren > 0);
    if (timerParked.length > 0) {
      const primary = waitStripSummary(timerParked[0].row);
      const extraCount = parked.length + blocked.length - 1;
      detail = extraCount > 0 ? `${ primary } (+${ extraCount } more waiting)` : primary;
    } else if (childManagers.length > 0) {
      const mgr = childManagers[0];
      const totalChildren = childManagers.reduce((sum, row) => sum + Math.max(0, row.waitingOnChildren), 0);
      const latest = mgr.lastCheckinSummary?.trim();
      detail = `${ mgr.label } waiting on ${ plural(mgr.waitingOnChildren, 'agent') }${ latest ? ` · Latest: ${ latest }` : '' }`;
      countdown = { text: `${ totalChildren } active`, expired: false, kind: 'waiting' };
    } else if (blocked.length > 0) {
      detail = blockedDetail(blocked[0]);
    } else {
      detail = parts.join(' · ');
    }

    if (armedHeartbeat) parts.push(`heartbeat every ${ armedHeartbeat.intervalMinutes } min`);
  } else if (armedHeartbeat) {
    state = 'monitoring';
    detail = `Heartbeat every ${ armedHeartbeat.intervalMinutes }m`;
    parts = [detail, ...(heartbeatCountdown ? [heartbeatCountdown.text] : [])];
    countdown = heartbeatCountdown;
  } else {
    state = 'idle';
    const idleAgents = input.agents.filter(row => row.state === 'parked' && parkedActivity(row).state === 'idle').length;
    parts = [idleAgents ? `${ plural(idleAgents, 'agent') } idle, waiting for a message` : 'nothing running or scheduled'];
    detail = '';
  }

  return {
    state,
    lead:         LEAD[state],
    parts,
    detail,
    countdown,
    statusReport: state === 'idle' ? null : (rawReport || null),
    items,
    lastActivityAt,
    ...(input.browserActivity ? { browserActivity: input.browserActivity } : {}),
  };
}

/**
 * A quiet agent in words: "quiet 6m · still running" when its container is
 * still attached, "no output for 12m · container gone" when it is not.
 */
export function quietDetail(row: AgentStateRow, now: number): string {
  const age = activityAge(now - (Date.parse(row.lastActivityAt) || now));
  if (row.runtimeAlive) return `quiet ${ age } · still running`;
  return `no output for ${ age }${ row.runtimeAlive === false ? ' · container gone' : '' }`;
}

/** "12s", "4m", "2h": compact age for the status line. */
export function activityAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${ seconds }s`;
  if (seconds < 3600) return `${ Math.floor(seconds / 60) }m`;
  return `${ Math.floor(seconds / 3600) }h`;
}

/** Same agent-only breakdown for group counts and the expanded status view. */
export function agentCountSummary(rows: readonly AgentStateRow[]): string {
  const now = Date.now();
  const items = rows.map(row => agentItem(row, now)).filter((item): item is ThreadActivityItem => item !== null);
  const labels: [ThreadActivityState, string][] = [['working', 'working'], ['waiting', 'waiting'], ['quiet', 'quiet'], ['stalled', 'stopped responding']];
  const parts = labels.flatMap(([state, label]) => { const count = items.filter(item => item.state === state).length; return count ? [`${ count } ${ label }`] : [] });
  const idle = rows.filter(row => row.state === 'parked' && parkedActivity(row).state === 'idle').length;
  if (idle) parts.push(`${ idle } idle`);
  return parts.join(' · ');
}

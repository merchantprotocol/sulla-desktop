// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { parkedActivity, runningDetail, waitTarget } from '../../messages/threadActivity';

import type { AgentTraceHistoryData } from '@pkg/agent/app/Services/AgentTraceHistory';
import type { AgentJobCheckin } from '@pkg/agent/database/models/AgentJobMessagingModel';
import type { AgentResultItem } from '@pkg/shared/agentResults/AgentResultCard';
import type { AgentStateRow } from '@pkg/shared/agentState/AgentStateSnapshot';

import type { Message, ProactiveMessage, SubAgentExchangeMessage } from '../../models/Message';
import type { RenderedTranscriptEntry } from '../../services/browser/InlineBrowserTranscriptProjection';

export type ChildJobMilestonePhase = 'working' | 'waiting' | 'done' | 'failed' | 'stopped';

export interface ChildJobMilestoneSubworker {
  key:               string;
  name:              string;
  state:             ChildJobMilestonePhase;
  step:              string;
  startedAtMs?:      number;
  lastActivityAtMs?: number;
  waitReason?:       string | null;
  wakeAtMs?:         number | null;
}

export interface ChildJobMilestoneStep {
  id:          string;
  timeMs?:     number;
  timeLabel:   string;
  label:       string;
  text:        string;
  sub?:        string;
  current?:    boolean;
  subworkers?: readonly ChildJobMilestoneSubworker[];
}

export interface ChildJobMilestone {
  key:               string;
  jobId:             string;
  taskIndex:         number;
  threadId?:         string | null;
  agent:             string;
  agentId?:          string | null;
  phase:             ChildJobMilestonePhase;
  chip:              string;
  summary:           string;
  startedAtMs:       number;
  endedAtMs?:        number | null;
  wakeAtMs?:         number | null;
  waitReason?:       string | null;
  waitingOnChildren: number;
  steps:             readonly ChildJobMilestoneStep[];
  subworkers:        readonly ChildJobMilestoneSubworker[];
  footer:            string;
  isActive:          boolean;
}

export interface ChildJobMilestoneTranscriptEntry {
  kind:      'milestone';
  id:        string;
  createdAt: number;
  milestone: ChildJobMilestone;
}

export type StandardTranscriptEntry = RenderedTranscriptEntry | ChildJobMilestoneTranscriptEntry;

export interface ChildJobMilestoneInput {
  rootThreadId:    string;
  agents:          readonly AgentStateRow[];
  traceHistories?: ReadonlyMap<string, AgentTraceHistoryData>;
  messages?:       readonly Message[];
  now?:            number;
}

interface CorrelatedJob {
  key:         string;
  jobId:       string;
  taskIndex:   number;
  row?:        AgentStateRow;
  descendants: AgentStateRow[];
  launch?:     SubAgentExchangeMessage;
  reply?:      SubAgentExchangeMessage;
  result?:     { item: AgentResultItem; message: ProactiveMessage };
  history?:    AgentTraceHistoryData;
}

/**
 * Pure, deterministic projector correlating live AgentStateRow snapshots,
 * traceHistories check-ins, and transcript subagent_exchange / proactive
 * messages into ONE collapsible live-updating milestone pill per top-level
 * child job. Works purely from runtime state even when the parent stays
 * silent on `<overheard>` turns.
 */
export class ChildJobMilestoneProjection {
  project(
    entries: readonly RenderedTranscriptEntry[],
    input: ChildJobMilestoneInput,
  ): StandardTranscriptEntry[] {
    const milestones = this.buildMilestones(input);
    if (!milestones.length) return [...entries];

    const milestoneEntries: ChildJobMilestoneTranscriptEntry[] = milestones.map(milestone => ({
      kind:      'milestone',
      id:        `milestone:${ milestone.key }`,
      createdAt: milestone.startedAtMs,
      milestone,
    }));

    return [
      ...entries.map((entry, index) => ({ entry: entry as StandardTranscriptEntry, index, createdAt: entry.createdAt, priority: 0 })),
      ...milestoneEntries.map((entry, index) => ({ entry: entry as StandardTranscriptEntry, index: entries.length + index, createdAt: entry.createdAt, priority: 1 })),
    ]
      .sort((left, right) => left.createdAt - right.createdAt || left.priority - right.priority || left.index - right.index)
      .map(item => item.entry);
  }

  buildMilestones(input: ChildJobMilestoneInput): ChildJobMilestone[] {
    const now = input.now ?? Date.now();
    const scopedRows = input.agents.filter(row => row.rootThreadId === input.rootThreadId);
    const byKey = new Map<string, AgentStateRow>();
    for (const row of scopedRows) byKey.set(row.key, row);

    const topLevelByKey = new Map<string, CorrelatedJob>();
    const ensureJob = (key: string, jobId: string, taskIndex: number): CorrelatedJob => {
      let existing = topLevelByKey.get(key);
      if (!existing) {
        existing = {
          key,
          jobId,
          taskIndex,
          descendants: [],
          history:     input.traceHistories?.get(key),
        };
        topLevelByKey.set(key, existing);
      }
      return existing;
    };

    const resolveTopAncestor = (row: AgentStateRow): AgentStateRow | null => {
      let current: AgentStateRow = row;
      const visited = new Set<string>([current.key]);
      while (current.parentJobId) {
        const parentKey = this.taskKey(current.parentJobId, current.parentTaskIndex ?? 0);
        if (visited.has(parentKey)) break;
        visited.add(parentKey);
        const parent = byKey.get(parentKey);
        if (!parent) break;
        current = parent;
      }
      return current.key === row.key ? null : current;
    };

    for (const row of scopedRows) {
      if (row.depth === 0 || !row.parentJobId) {
        const job = ensureJob(row.key, row.jobId, row.taskIndex);
        job.row = row;
      }
    }

    for (const row of scopedRows) {
      if (row.depth > 0 && row.parentJobId) {
        const ancestor = resolveTopAncestor(row);
        if (ancestor) {
          const job = ensureJob(ancestor.key, ancestor.jobId, ancestor.taskIndex);
          job.row ??= ancestor;
          job.descendants.push(row);
        } else {
          // Live orphan child whose parent row is no longer in the snapshot: keep it visible.
          const job = ensureJob(row.key, row.jobId, row.taskIndex);
          job.row = row;
        }
      }
    }

    // Correlate transcript subagent_exchange and proactive result messages onto existing jobs.
    for (const message of input.messages ?? []) {
      if (message.kind === 'subagent_exchange' && message.jobId) {
        const key = this.taskKey(message.jobId, message.taskIndex ?? 0);
        const job = topLevelByKey.get(key);
        if (!job) continue;
        if (message.direction === 'to_agent') {
          if (!job.launch || message.createdAt < job.launch.createdAt) job.launch = message;
        } else if (!job.reply || message.createdAt >= job.reply.createdAt) {
          job.reply = message;
        }
      } else if (message.kind === 'proactive' && message.result?.items?.length) {
        for (const item of message.result.items) {
          const key = this.taskKey(item.jobId, item.taskIndex ?? 0);
          const job = topLevelByKey.get(key);
          if (!job) continue;
          const prevEnded = job.result?.item.endedAt ?? job.result?.message.createdAt ?? 0;
          const nextEnded = item.endedAt ?? message.createdAt;
          if (!job.result || nextEnded >= prevEnded) {
            job.result = { item, message };
          }
        }
      }
    }

    const milestones: ChildJobMilestone[] = [];
    for (const job of topLevelByKey.values()) {
      milestones.push(this.toMilestone(job, now));
    }
    return milestones.sort((a, b) => a.startedAtMs - b.startedAtMs || a.key.localeCompare(b.key));
  }

  private toMilestone(job: CorrelatedJob, now: number): ChildJobMilestone {
    const row = job.row;
    const phase = this.resolvePhase(job);
    const wakeAtMs = this.parseTimestamp(row?.wakeAt);
    const waitReason = row?.waitReason ? this.shortenShas(row.waitReason) : null;
    const waitingOnChildren = row?.waitingOnChildren ?? 0;
    const agent = (row?.label || job.result?.item.label || job.launch?.label || row?.agentId || 'Sub-agent').trim();
    const startedAtMs = this.resolveStartedAt(job, now);
    const endedAtMs = this.resolveEndedAt(job, phase);
    const isActive = phase === 'working' || phase === 'waiting';
    const subworkers = this.buildSubworkers(job.descendants, now);
    const chip = this.resolveChip(job, phase, wakeAtMs, waitingOnChildren, now);
    const summary = this.resolveSummary(job, phase, waitReason, waitingOnChildren, now);
    const steps = this.buildSteps(job, phase, agent, startedAtMs, endedAtMs, waitReason, wakeAtMs, waitingOnChildren, summary, subworkers);
    const footer = this.resolveFooter(phase, steps.length, waitingOnChildren);

    return {
      key:       job.key,
      jobId:     job.jobId,
      taskIndex: job.taskIndex,
      threadId:  row?.threadId ?? job.result?.item.threadId ?? null,
      agent,
      agentId:   row?.agentId ?? job.launch?.agentId ?? null,
      phase,
      chip,
      summary,
      startedAtMs,
      endedAtMs,
      wakeAtMs:  phase === 'waiting' ? wakeAtMs : null,
      waitReason,
      waitingOnChildren,
      steps,
      subworkers,
      footer,
      isActive,
    };
  }

  private resolvePhase(job: CorrelatedJob): ChildJobMilestonePhase {
    const row = job.row;
    if (row) {
      switch (row.state) {
      case 'queued':
      case 'working':
      case 'quiet':
        return 'working';
      case 'parked':
        return parkedActivity(row).state === 'waiting' ? 'waiting' : 'done';
      case 'blocked':
        return 'waiting';
      case 'done':
        return 'done';
      case 'stopped':
        return 'stopped';
      case 'failed':
      case 'lost':
        return 'failed';
      }
    }
    const resultStatus = job.result?.item.status;
    if (resultStatus === 'completed') return 'done';
    if (resultStatus === 'stopped') return 'stopped';
    if (resultStatus === 'error') return 'failed';
    if (resultStatus === 'blocked') return 'waiting';
    if (job.reply?.status === 'done') return 'done';
    if (job.reply?.status === 'stopped') return 'stopped';
    if (job.reply?.status === 'failed') return 'failed';
    return 'working';
  }

  private resolveChip(
    job: CorrelatedJob,
    phase: ChildJobMilestonePhase,
    wakeAtMs: number | null,
    waitingOnChildren: number,
    now: number,
  ): string {
    const row = job.row;
    if (phase === 'working') return row?.state === 'queued' ? 'Starting' : 'Working';
    if (phase === 'waiting') {
      if (wakeAtMs !== null && wakeAtMs <= now) return 'Waking';
      if (row && waitTarget(row) === 'github') return 'Waiting · CI';
      if (waitingOnChildren > 0) return `Waiting · ${ waitingOnChildren } ${ waitingOnChildren === 1 ? 'agent' : 'agents' }`;
      if (row?.state === 'blocked') return 'Blocked';
      return 'Waiting';
    }
    if (phase === 'done') return 'Done';
    if (phase === 'stopped') return 'Stopped';
    return 'Failed';
  }

  private resolveSummary(
    job: CorrelatedJob,
    phase: ChildJobMilestonePhase,
    waitReason: string | null,
    waitingOnChildren: number,
    now: number,
  ): string {
    const row = job.row;
    if (phase === 'waiting') {
      if (waitReason) return waitReason;
      if (waitingOnChildren > 0) {
        const latest = row?.lastCheckinSummary?.trim();
        return latest || `Waiting on ${ waitingOnChildren } active ${ waitingOnChildren === 1 ? 'agent' : 'agents' }`;
      }
      if (row?.state === 'blocked') return (row.stateReason || row.lastCheckinSummary || 'Reported a blocker').trim();
      return (row?.stateReason || 'Waiting for scheduled check').trim();
    }
    if (phase === 'working') {
      const running = row ? runningDetail(row, now) : undefined;
      if (running) return running;
      const latestCheckin = this.latestCheckinSummary(job);
      if (latestCheckin) return latestCheckin;
      if (row?.lastAction?.label) return row.lastAction.label;
      if (row?.stateReason) return row.stateReason;
      return row?.state === 'queued' ? 'Starting…' : 'Working…';
    }
    // Terminal phase: prefer structured result outcome, then reply summary, then check-in/reason.
    const outcome = job.result?.item.outcome?.trim() ||
      job.reply?.summary?.trim() ||
      row?.lastCheckinSummary?.trim() ||
      row?.stopReason?.trim() ||
      row?.stateReason?.trim();
    if (outcome) return this.shortenShas(outcome);
    if (phase === 'done') return 'Completed';
    if (phase === 'stopped') return 'Stopped';
    return 'Failed';
  }

  private buildSubworkers(descendants: readonly AgentStateRow[], now: number): ChildJobMilestoneSubworker[] {
    return descendants.map(child => {
      const state: ChildJobMilestonePhase = child.state === 'done'
        ? 'done'
        : child.state === 'stopped'
          ? 'stopped'
          : child.state === 'failed' || child.state === 'lost'
            ? 'failed'
            : child.state === 'parked' || child.state === 'blocked'
              ? 'waiting'
              : 'working';
      const step = (
        (state === 'waiting' && child.waitReason ? this.shortenShas(child.waitReason) : undefined) ||
        runningDetail(child, now) ||
        child.lastCheckinSummary?.trim() ||
        child.lastAction?.label ||
        child.stateReason?.trim() ||
        (state === 'done' ? 'Completed' : state === 'working' ? 'Working…' : 'Waiting')
      );
      return {
        key:              child.key,
        name:             child.label || child.agentId || 'Worker',
        state,
        step,
        startedAtMs:      this.parseTimestamp(child.startedAt) ?? undefined,
        lastActivityAtMs: this.parseTimestamp(child.lastActivityAt) ?? undefined,
        waitReason:       child.waitReason ? this.shortenShas(child.waitReason) : null,
        wakeAtMs:         this.parseTimestamp(child.wakeAt),
      };
    });
  }

  private buildSteps(
    job: CorrelatedJob,
    phase: ChildJobMilestonePhase,
    agent: string,
    startedAtMs: number,
    endedAtMs: number | null,
    waitReason: string | null,
    wakeAtMs: number | null,
    waitingOnChildren: number,
    summary: string,
    subworkers: readonly ChildJobMilestoneSubworker[],
  ): ChildJobMilestoneStep[] {
    const row = job.row;
    const steps: ChildJobMilestoneStep[] = [];
    const seenKeys = new Set<string>();

    const launchText = job.launch?.summary?.trim() ||
      (row?.agentId ? `Spawned ${ row.agentId }` : `Spawned ${ agent }`);
    steps.push({
      id:        `${ job.key }:started`,
      timeMs:    startedAtMs,
      timeLabel: this.clock(startedAtMs),
      label:     'Started',
      text:      this.shortenShas(launchText),
    });

    // Deduplicated check-ins from traceHistories + fallback lastCheckinSummary.
    const checkins = this.collectCheckins(job);
    for (let i = 0; i < checkins.length; i++) {
      const checkin = checkins[i];
      const text = this.shortenShas(checkin.summary.trim());
      if (!text) continue;
      const stepLabel = checkin.step && checkin.step.toLowerCase() !== 'progress' ? checkin.step : 'Check-in';
      const dedupeKey = `${ stepLabel.toLowerCase() }|${ text.replace(/\s+/g, ' ').toLowerCase() }`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      steps.push({
        id:        `${ job.key }:checkin:${ i }`,
        timeMs:    checkin.createdAt,
        timeLabel: this.clock(checkin.createdAt),
        label:     stepLabel,
        text,
      });
    }

    const lastStep = steps[steps.length - 1];
    const normalizedSummary = summary.replace(/\s+/g, ' ').toLowerCase();

    if (phase === 'waiting') {
      const waitTime = this.parseTimestamp(row?.lastActivityAt) ?? startedAtMs;
      if (waitingOnChildren > 0) {
        steps.push({
          id:        `${ job.key }:waiting-children`,
          timeMs:    waitTime,
          timeLabel: this.clock(waitTime),
          label:     `Waiting on ${ waitingOnChildren } ${ waitingOnChildren === 1 ? 'agent' : 'agents' }`,
          text:      row?.lastCheckinSummary?.trim() || 'Parked until active workers return contracts',
          current:   true,
          ...(subworkers.length ? { subworkers } : {}),
        });
      } else {
        steps.push({
          id:        `${ job.key }:waiting`,
          timeMs:    waitTime,
          timeLabel: this.clock(waitTime),
          label:     row?.state === 'blocked' ? 'Blocked' : 'Waiting',
          text:      waitReason || summary,
          sub:       wakeAtMs ? 'Parked via agents/wait' : undefined,
          current:   true,
        });
      }
    } else if (phase === 'working') {
      const sameAsLast = lastStep && lastStep.label !== 'Started' &&
        lastStep.text.replace(/\s+/g, ' ').toLowerCase() === normalizedSummary;
      if (sameAsLast) {
        lastStep.current = true;
      } else {
        const activeTime = this.parseTimestamp(row?.lastActivityAt) ?? startedAtMs;
        steps.push({
          id:        `${ job.key }:working`,
          timeMs:    activeTime,
          timeLabel: this.clock(activeTime),
          label:     row?.state === 'queued' ? 'Starting' : 'Working',
          text:      summary,
          current:   true,
        });
      }
    } else {
      const doneTime = endedAtMs ?? this.parseTimestamp(row?.lastActivityAt) ?? startedAtMs;
      const doneLabel = phase === 'done' ? 'Done' : phase === 'stopped' ? 'Stopped' : 'Failed';
      steps.push({
        id:        `${ job.key }:terminal`,
        timeMs:    doneTime,
        timeLabel: this.clock(doneTime),
        label:     doneLabel,
        text:      summary,
        current:   true,
      });
    }

    return steps;
  }

  private collectCheckins(job: CorrelatedJob): AgentJobCheckin[] {
    const historyCheckins = [...(job.history?.checkins ?? [])]
      .filter(c => typeof c.summary === 'string' && c.summary.trim().length > 0)
      .sort((a, b) => a.createdAt - b.createdAt);

    const rowSummary = job.row?.lastCheckinSummary?.trim();
    if (rowSummary) {
      const alreadyPresent = historyCheckins.some(
        c => c.summary.trim().replace(/\s+/g, ' ').toLowerCase() === rowSummary.replace(/\s+/g, ' ').toLowerCase(),
      );
      if (!alreadyPresent) {
        historyCheckins.push({
          step:         'Check-in',
          summary:      rowSummary,
          filesTouched: [],
          blockers:     [],
          createdAt:    this.parseTimestamp(job.row?.lastCheckinAt) ?? this.parseTimestamp(job.row?.lastActivityAt) ?? Date.now(),
        });
      }
    }
    return historyCheckins;
  }

  private latestCheckinSummary(job: CorrelatedJob): string | null {
    const rowSummary = job.row?.lastCheckinSummary?.trim();
    if (rowSummary) return this.shortenShas(rowSummary);
    const checkins = job.history?.checkins;
    if (checkins && checkins.length > 0) {
      const latest = checkins[checkins.length - 1]?.summary?.trim();
      if (latest) return this.shortenShas(latest);
    }
    return null;
  }

  private resolveStartedAt(job: CorrelatedJob, now: number): number {
    const candidates = [
      this.parseTimestamp(job.row?.startedAt),
      job.launch?.createdAt ?? null,
      job.history?.checkins[0]?.createdAt ?? null,
      this.parseTimestamp(job.row?.lastActivityAt),
      job.result?.message.createdAt ?? null,
    ].filter((v): v is number => v !== null && Number.isFinite(v));
    return candidates.length ? Math.min(...candidates) : now;
  }

  private resolveEndedAt(job: CorrelatedJob, phase: ChildJobMilestonePhase): number | null {
    if (phase === 'working' || phase === 'waiting') return null;
    return this.parseTimestamp(job.row?.endedAt) ??
      job.result?.item.endedAt ??
      job.reply?.createdAt ??
      this.parseTimestamp(job.row?.lastActivityAt);
  }

  private resolveFooter(phase: ChildJobMilestonePhase, stepCount: number, waitingOnChildren: number): string {
    if (phase === 'waiting' && waitingOnChildren > 0) {
      return `Manager parked · ${ waitingOnChildren } active ${ waitingOnChildren === 1 ? 'descendant' : 'descendants' } tracked live`;
    }
    if (phase === 'waiting') return 'Single pill updated in place · zero parent chat spam';
    if (phase === 'working') return 'Active · updates in place on each runtime event';
    const label = phase === 'done' ? 'Completed' : phase === 'stopped' ? 'Stopped' : 'Failed';
    return `${ label } · ${ stepCount } ${ stepCount === 1 ? 'milestone' : 'milestones' } collapsed in place`;
  }

  private taskKey(jobId: string, taskIndex = 0): string {
    return `${ jobId }:${ taskIndex }`;
  }

  private parseTimestamp(iso?: string | null): number | null {
    if (!iso) return null;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  }

  private shortenShas(text: string): string {
    return text.replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, '$1').trim();
  }

  private clock(ms: number): string {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    return `${ String(d.getHours()).padStart(2, '0') }:${ String(d.getMinutes()).padStart(2, '0') }`;
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { RunawayAlarmThresholds, type RunawaySettingsReader } from '../../ValueObjects/RunawayAlarmThresholds';
import type { AlarmIncidentRepository } from '../../Repositories/AlarmIncidentRepository';
import type { RunawayAlarmCardPresenter } from './RunawayAlarmCardPresenter';
import type { RunawayAlarmCardSender } from './RunawayAlarmCardSender';
import { RunawayDetector } from './RunawayDetector';
import type {
  NewRunawayIncident,
  RunawayAgentWindowCounts,
  RunawayCandidate,
  RunawayIncident,
  RunawayReplayIncident,
  RunawayReplayResult,
  RunawayStopOutcome,
  RunawayTickResult,
  RunawayTokenSource,
  RunawayTurnSource,
} from './RunawayAlarmTypes';

/** The parts of an agent job the alarm reads. */
export interface RunawayJobView {
  parentThreadId?: string | null;
  tasks: ReadonlyArray<{ threadId?: string; label?: string; agentId?: string }>;
}
export interface RunawayJobLookup { job(jobId: string): Promise<RunawayJobView | undefined> }

/** The existing stop path (AgentJobService.stopJobTask with StopPrincipal.system('runaway-alarm')). */
export interface RunawayJobStopper {
  stopTask(jobId: string, taskIndex: number, reason: string): Promise<'stopped' | 'not-found' | 'already-finished' | 'forbidden'>;
}

export interface RunawayAlarmLogger { warn(message: string, error?: unknown): void }

/**
 * Runaway alarm (token-insights story D, acceptance T5 + T6).
 *
 * Each tick evaluates the last rolling hour: one agent over N empty turns, or
 * the fleet over its turns/hour limit. A breach opens at most one incident per
 * agent (dedupe key = rule + agent + incident start hour, enforced by the
 * table's primary key), and a new incident for the same agent needs a full
 * quiet hour first. For a new per-agent incident it stops that job task once
 * through the existing stop path (the stop result is the manager's only
 * notice) and raises one human-only card. It never sends an agent message,
 * never wakes or resumes anything, and never stops a top-level chat.
 */
export class RunawayAlarmService {
  static readonly CARD_MAX_ATTEMPTS = 5;
  static readonly CARD_RETRY_WINDOW_MS = 24 * 60 * 60_000;
  static readonly REPLAY_MAX_SPAN_MS = 8 * 24 * 60 * 60_000;
  static readonly DEFAULT_STEP_MINUTES = 5;
  /** Last quiet log per exempt agent, so a busy memory writer logs at most once per quiet hour. */
  private readonly quietLogged = new Map<string, Date>();

  constructor(
    private readonly turns: RunawayTurnSource,
    private readonly tokens: RunawayTokenSource,
    private readonly incidents: AlarmIncidentRepository,
    private readonly settings: RunawaySettingsReader,
    private readonly detector: RunawayDetector,
    private readonly jobs: RunawayJobLookup,
    private readonly stopper: RunawayJobStopper,
    private readonly cards: RunawayAlarmCardSender,
    private readonly presenter: RunawayAlarmCardPresenter,
    private readonly now: () => Date = () => new Date(),
    private readonly logger: RunawayAlarmLogger = { warn: (message, error) => console.warn(message, error) },
  ) {}

  /** One live evaluation of the hour ending now. */
  async tick(): Promise<RunawayTickResult> {
    const thresholds = await this.thresholds();
    const result: RunawayTickResult = { fired: 0, cardsDelivered: 0, stopped: 0 };
    if (thresholds.perAgentActive || thresholds.fleetActive) {
      const windowEnd = this.now();
      const { candidates, exempt } = await this.evaluateWindow(windowEnd, thresholds);
      await this.logExempt(exempt, windowEnd);
      for (const candidate of candidates) {
        const opened = await this.open(candidate);
        if (!opened) continue;
        result.fired++;
        if (opened.stopOutcome === 'stopped') result.stopped++;
      }
    }
    // Finish incidents whose stop or card did not complete (crash, no chat yet), even if the alarm was just switched off.
    // Exempt writer rows drain here too: applyStop never stops them and records them as acted.
    for (const incident of await this.incidents.pendingActions()) {
      if (await this.applyStop(incident) === 'stopped') result.stopped++;
    }
    const since = new Date(this.now().getTime() - RunawayAlarmService.CARD_RETRY_WINDOW_MS);
    for (const incident of await this.incidents.undeliveredCards(RunawayAlarmService.CARD_MAX_ATTEMPTS, since)) {
      // Incidents stored for memory writers before the exemption never become a card; retire them so they leave the queue.
      if (this.detector.isExempt(incident)) {
        await this.incidents.markCardDelivered(incident.id, null);
        continue;
      }
      if (await this.deliverCard(incident)) result.cardsDelivered++;
    }
    return result;
  }

  /**
   * Dry run over history: evaluates every `stepMinutes` window end in [from, to]
   * with the same detector and the same quiet-hour dedupe, and returns which
   * incidents would fire and when. It never writes, stops or sends anything.
   */
  async replay(from: Date, to: Date, options: { stepMinutes?: number; thresholds?: RunawayAlarmThresholds } = {}): Promise<RunawayReplayResult> {
    if (!(from instanceof Date) || !(to instanceof Date) || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new Error('replay needs valid from/to dates.');
    if (to.getTime() <= from.getTime()) throw new Error('replay needs "to" after "from".');
    if (to.getTime() - from.getTime() > RunawayAlarmService.REPLAY_MAX_SPAN_MS) throw new Error('replay covers at most 8 days at a time.');
    const step = Math.max(1, Math.min(60, Math.floor(options.stepMinutes ?? RunawayAlarmService.DEFAULT_STEP_MINUTES)));
    // A replay answers "what would fire with these limits", so the on/off toggle doesn't silence it.
    const base = options.thresholds ?? await this.thresholds();
    const thresholds = new RunawayAlarmThresholds({ ...base.values, enabled: true });
    const lastOver = new Map<string, Date>();
    const fired: RunawayReplayIncident[] = [];
    let windows = 0;
    for (let end = from.getTime() + step * 60_000; end <= to.getTime(); end += step * 60_000) {
      windows++;
      const windowEnd = new Date(end);
      for (const candidate of await this.evaluate(windowEnd, thresholds)) {
        const memoryKey = `${ candidate.rule }|${ candidate.agentKey }`;
        const isNew = this.detector.isNewEpisode(lastOver.get(memoryKey), windowEnd);
        lastOver.set(memoryKey, windowEnd);
        if (!isNew) continue;
        fired.push({
          rule: candidate.rule, agentKey: candidate.agentKey, agentId: candidate.agentId, jobId: candidate.jobId, threadId: candidate.threadId,
          dominantWakeReason: candidate.dominantWakeReason, turns: candidate.turns, emptyTurns: candidate.emptyTurns, threshold: candidate.threshold,
          tokensLastHour: await this.tokensFor(candidate), windowStart: candidate.windowStart.toISOString(), firedAt: windowEnd.toISOString(),
        });
      }
    }
    return { from: from.toISOString(), to: to.toISOString(), stepMinutes: step, thresholds: thresholds.values, windows, incidents: fired };
  }

  /** Incidents fired since `since`, newest first (story E's alarm list). */
  listIncidents(since: Date, limit?: number): Promise<RunawayIncident[]> {
    return this.incidents.listSince(since, limit);
  }

  private thresholds(): Promise<RunawayAlarmThresholds> {
    return RunawayAlarmThresholds.load(this.settings).catch(error => {
      this.logger.warn('[RunawayAlarm] Could not read alarm settings; using the defaults.', error);
      return RunawayAlarmThresholds.defaults();
    });
  }

  private async evaluate(windowEnd: Date, thresholds: RunawayAlarmThresholds): Promise<RunawayCandidate[]> {
    return (await this.evaluateWindow(windowEnd, thresholds)).candidates;
  }

  private async evaluateWindow(windowEnd: Date, thresholds: RunawayAlarmThresholds): Promise<{ candidates: RunawayCandidate[]; exempt: RunawayAgentWindowCounts[] }> {
    const windowStart = new Date(windowEnd.getTime() - RunawayDetector.WINDOW_MS);
    const [counts, fleet] = await Promise.all([
      this.turns.emptyTurnsPerAgentInWindow(windowStart, windowEnd),
      thresholds.fleetActive ? this.turns.fleetTurns(windowStart, windowEnd) : Promise.resolve(0),
    ]);
    return { candidates: this.detector.detect(windowEnd, counts, fleet, thresholds), exempt: this.detector.exemptBreaches(counts, thresholds) };
  }

  /**
   * A memory writer over the empty-turn limit is normal; it gets one quiet log line per quiet hour
   * (with its tokens, so a real token-burning writer loop is still visible in the logs), never a card or a stop.
   */
  private async logExempt(rows: readonly RunawayAgentWindowCounts[], windowEnd: Date): Promise<void> {
    for (const row of rows) {
      const key = this.detector.agentKey(row);
      if (!this.detector.isNewEpisode(this.quietLogged.get(key), windowEnd)) continue;
      this.quietLogged.set(key, windowEnd);
      const windowStart = new Date(windowEnd.getTime() - RunawayDetector.WINDOW_MS);
      const tokens = await this.tokensFor({
        rule: 'agent_empty_turns', agentKey: key, agentId: row.agentId, jobId: row.jobId, taskIndex: null, threadId: row.threadId,
        dominantWakeReason: row.dominantWakeReason, turns: row.turns, emptyTurns: row.emptyTurns, threshold: 0, windowStart, windowEnd, topAgents: [],
      });
      this.logger.warn(`[RunawayAlarm] Memory writer ${ row.agentId } ran ${ row.emptyTurns } empty of ${ row.turns } turns in the last hour (${ tokens } tokens); exempt, no card or stop.`);
    }
  }

  /** Opens a new incident (and applies its stop), or extends the agent's current one. Returns only a new incident's stop result. */
  private async open(candidate: RunawayCandidate): Promise<{ id: string; stopOutcome: RunawayStopOutcome | undefined } | undefined> {
    const latest = await this.incidents.latestForAgent(candidate.rule, candidate.agentKey);
    if (latest && !this.detector.isNewEpisode(latest.lastOverAt, candidate.windowEnd)) {
      await this.incidents.touch(latest.id, candidate.windowEnd, candidate.turns, candidate.emptyTurns);
      return undefined;
    }
    const located = candidate.jobId ? await this.locate(candidate.jobId, candidate.taskIndex, candidate.threadId, candidate.agentId) : undefined;
    const resolved = { ...candidate, taskIndex: located?.taskIndex ?? candidate.taskIndex, threadId: candidate.threadId ?? located?.threadId ?? null };
    const incident: NewRunawayIncident = {
      ...resolved,
      id:             this.detector.incidentKey(candidate.rule, candidate.agentKey, candidate.windowEnd),
      tokensLastHour: await this.tokensFor(resolved),
      agentLabel:     located?.label ?? candidate.agentId,
    };
    if (!await this.incidents.insert(incident)) return undefined;
    const stored = await this.incidents.find(incident.id);
    return { id: incident.id, stopOutcome: stored ? await this.applyStop(stored) : undefined };
  }

  /** Stops the offending job task once. Fleet incidents and top-level chats are never stopped. */
  private async applyStop(incident: RunawayIncident): Promise<RunawayStopOutcome> {
    let outcome: RunawayStopOutcome = incident.rule === 'fleet_turns' ? 'skipped_fleet' : 'skipped_no_job';
    let managerNotified = false;
    try {
      if (incident.rule === 'agent_empty_turns' && incident.jobId && !this.detector.isExempt(incident)) {
        const job = await this.jobs.job(incident.jobId);
        const taskIndex = incident.taskIndex ?? (job ? this.taskIndexOf(job, null, incident.threadId, incident.agentId) : null);
        if (!job || taskIndex === null) {
          outcome = 'not-found';
        } else {
          outcome = await this.stopper.stopTask(incident.jobId, taskIndex, this.presenter.stopReason(incident));
          managerNotified = outcome === 'stopped' && Boolean(job.parentThreadId);
        }
      }
    } catch (error) {
      // Tell the human instead of retrying silently: the card says it could not be stopped automatically.
      this.logger.warn(`[RunawayAlarm] Could not stop ${ incident.jobId ?? incident.agentKey }; the card will ask the human to stop it.`, error);
      outcome = 'not-found';
      managerNotified = false;
    }
    await this.incidents.recordStop(incident.id, outcome, managerNotified);
    return outcome;
  }

  private async deliverCard(incident: RunawayIncident): Promise<boolean> {
    try {
      // No chat target yet (fresh install) is not a failed attempt; it is retried for 24 hours.
      const decisionId = await this.cards.send(incident);
      if (!decisionId) return false;
      await this.incidents.markCardDelivered(incident.id, decisionId);
      return true;
    } catch (error) {
      await this.incidents.markCardAttempt(incident.id).catch(() => undefined);
      this.logger.warn(`[RunawayAlarm] Could not deliver the card for ${ incident.id }.`, error);
      return false;
    }
  }

  private async locate(jobId: string, taskIndex: number | null, threadId: string | null, agentId: string | null): Promise<{ taskIndex: number | null; label: string | null; threadId: string | null } | undefined> {
    try {
      const job = await this.jobs.job(jobId);
      if (!job) return undefined;
      const index = this.taskIndexOf(job, taskIndex, threadId, agentId);
      const task = index === null ? undefined : job.tasks[index];
      return { taskIndex: index, label: task?.label || task?.agentId || null, threadId: task?.threadId ?? null };
    } catch (error) {
      this.logger.warn(`[RunawayAlarm] Could not read job ${ jobId }.`, error);
      return undefined;
    }
  }

  /**
   * The one task to stop: the reported task index, else the task on the reported thread, else the only task
   * of this agent in the job. Ambiguous (several sibling tasks of the same agent, no task/thread) -> null:
   * nothing is stopped and the card asks the human, so a sibling is never stopped by mistake.
   */
  private taskIndexOf(job: RunawayJobView, taskIndex: number | null, threadId: string | null, agentId: string | null): number | null {
    if (taskIndex !== null) return job.tasks[taskIndex] ? taskIndex : null;
    if (threadId) {
      const index = job.tasks.findIndex(task => task.threadId === threadId);
      return index >= 0 ? index : null;
    }
    const matches = job.tasks.map((task, index) => ({ task, index })).filter(({ task }) => !agentId || task.agentId === agentId);
    return matches.length === 1 ? matches[0].index : null;
  }

  /** Ledger rows may lack a thread id; a job match with no conflicting thread counts as the same agent. */
  private sameAgent(row: { agentId: string | null; jobId: string | null; threadId: string | null }, candidate: RunawayCandidate): boolean {
    if (candidate.jobId) {
      return row.jobId === candidate.jobId && (!row.threadId || !candidate.threadId || row.threadId === candidate.threadId) &&
        (!row.agentId || !candidate.agentId || row.agentId === candidate.agentId);
    }
    if (candidate.threadId) return !row.jobId && row.threadId === candidate.threadId;
    return !row.jobId && !row.threadId && row.agentId === candidate.agentId;
  }

  /** Tokens the agent (or the whole fleet) spent in the incident window, from the usage ledger. */
  private async tokensFor(candidate: RunawayCandidate): Promise<number> {
    try {
      const rows = await this.tokens.aggregateByAgent(candidate.windowStart, candidate.windowEnd, 1000);
      const matching = candidate.rule === 'fleet_turns' ? rows : rows.filter(row => this.sameAgent(row, candidate));
      return matching.reduce((sum, row) => sum + (Number.isFinite(Number(row.totalTokens)) ? Number(row.totalTokens) : 0), 0);
    } catch (error) {
      this.logger.warn('[RunawayAlarm] Could not read token totals.', error);
      return 0;
    }
  }
}

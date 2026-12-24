// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// HeartbeatService.ts

import { startCaffeinate, stopCaffeinate, scheduleWake } from '../../main/SleepPreventionService';
import { HeartbeatRunAuditModel, type HeartbeatRunProvenance } from '../database/models/HeartbeatRunAuditModel';
import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import { runCommand } from '../tools/util/CommandRunner';
import { HeartbeatQuotaPacer, type HeartbeatQuotaPaceDecision } from './heartbeat-pacing/HeartbeatQuotaPacer';
import { HeartbeatQuotaReader } from './heartbeat-pacing/HeartbeatQuotaReader';
import { HeartbeatPaceStateStore } from './heartbeat-pacing/HeartbeatPaceStateStore';

import { SullaDockerEnvironment } from '@pkg/utils/SullaDockerEnvironment';

// ── Event History Types ──

export type HeartbeatEventType =
  | 'scheduler_started'
  | 'scheduler_check'
  | 'heartbeat_skipped'
  | 'heartbeat_triggered'
  | 'heartbeat_completed'
  | 'heartbeat_error'
  | 'heartbeat_already_running'
  | 'heartbeat_aborted'
  | 'sleep_prevention_started'
  | 'sleep_prevention_stopped'
  | 'wake_scheduled'
  | 'container_alert';

export interface HeartbeatEvent {
  ts:          number;
  type:        HeartbeatEventType;
  message:     string;
  durationMs?: number;
  error?:      string;
  meta?:       Record<string, unknown>;
}

export interface HeartbeatStatus {
  initialized:      boolean;
  isExecuting:      boolean;
  lastTriggerMs:    number;
  schedulerRunning: boolean;
  totalTriggers:    number;
  totalErrors:      number;
  totalSkips:       number;
  consecutiveFailures: number;
  uptimeMs:         number;
}

interface HeartbeatProjectsAudit {
  selectedTaskId?: string;
  selectedProjectId?: string;
  selectedEpicId?: string | null;
  selectedTaskStatus?: string;
  selectedTaskAssignee?: string | null;
  selectedTaskLastMovedAt?: string;
}

const MAX_EVENT_HISTORY = 200;

// A container that's still inside Docker's health start_period (or has no
// healthcheck but only just started) restarts normally while its own
// dependencies come up — that's not an operator-actionable crash.
const CONTAINER_START_GRACE_MS = 2 * 60 * 1000;

// Consecutive-failure escalation. Threshold uses === as a latch: one
// notification per outage, re-armed only by a successful cycle; while the
// outage persists we re-ping every RENOTIFY_EVERY-th failure.
const CONSECUTIVE_FAILURE_THRESHOLD = 3;
const CONSECUTIVE_FAILURE_RENOTIFY_EVERY = 25;

let heartbeatServiceInstance: HeartbeatService | null = null;

export function getHeartbeatService(): HeartbeatService {
  if (!heartbeatServiceInstance) {
    heartbeatServiceInstance = new HeartbeatService();
  }
  return heartbeatServiceInstance;
}

export class HeartbeatService {
  private readonly dockerEnv: SullaDockerEnvironment;
  private paceDecision: HeartbeatQuotaPaceDecision | null = null;
  private lastScheduledWakeAt: string | null = null;
  private refreshPaceOnNextCheck = false;

  constructor(
    dockerEnv: SullaDockerEnvironment = new SullaDockerEnvironment(),
    private readonly quotaReader: HeartbeatQuotaReader = new HeartbeatQuotaReader(),
    private readonly paceStateStore: HeartbeatPaceStateStore = new HeartbeatPaceStateStore(),
    private readonly quotaPacer: HeartbeatQuotaPacer = new HeartbeatQuotaPacer(),
  ) {
    this.dockerEnv = dockerEnv;
  }

  private initialized = false;
  private schedulerId:  ReturnType<typeof setInterval> | null = null;
  private alignTimerId: ReturnType<typeof setTimeout> | null = null;
  private isExecuting = false;
  private lastTriggerMs = 0; // simple in-memory last-run tracker
  private wakeRequested: string | null = null; // reason for an early run at the next minute check

  // ── Circular event history buffer ──
  private eventBuffer: (HeartbeatEvent | null)[] = new Array(MAX_EVENT_HISTORY).fill(null);
  private eventHead = 0;   // next write position
  private eventCount = 0;  // total events written (for ordering)

  private totalTriggers = 0;
  private totalErrors = 0;
  private totalSkips = 0;
  // Failed cycles in a row (aborts and already-running skips don't count).
  // In-memory only: an outage is a run of failures within one process, and
  // the notification fires at cycle 3 — persistence across restarts would
  // only matter for outages shorter than the threshold.
  private consecutiveFailures = 0;
  private startedAtMs = 0;

  // ── Abort controller for in-flight heartbeat ──
  private activeAbort: AbortController | null = null;

  private executionStartedMs = 0;
  private suspendStartedMs = 0;
  private auditRunSequence = 0;
  private busySkipCount = 0;
  private busySkipExecutionStartedMs = 0;
  private busySkipFirstAtMs = 0;
  private busySkipLastCompletedAtMs = 0;

  // ── Standing sleep-prevention (continuous, not per-cycle) ──
  // The per-execution caffeinate (startCaffeinate('heartbeat') in
  // triggerHeartbeat) only spans a single cycle. Between cycles nothing held
  // the Mac awake, so an idle-sleep in the inter-cycle gap froze the 60s
  // scheduler timer — and scheduleWake() is a root-gated no-op, so nothing
  // woke it. The operator silently stopped standing until a manual wake.
  // Fix: hold caffeinate -i -s for the WHOLE enabled lifetime, transition-
  // guarded so we call start/stop once per toggle (not every minute).
  // Limits (documented, need root/pmset to fully solve): caffeinate -s only
  // asserts on AC power and does not defeat clamshell/lid-close sleep.
  private standingCaffeineHeld = false;

  // Docker health alerts are intentionally in-memory: a single alert per
  // container incident, re-armed after the container returns to a clean state.
  private containerRestartCounts = new Map<string, number>();
  private containerAlerts = new Set<string>();

  async initialize(): Promise<void> {
    if (this.initialized) return;
    console.log('[HeartbeatService] Initializing scheduler...');
    this.initialized = true;
    this.startedAtMs = Date.now();
    const persisted = Number(await SullaSettingsModel.get('heartbeatLastTriggerMs', 0)) || 0;
    if (persisted > 0) this.lastTriggerMs = persisted;
    this.paceDecision = await this.paceStateStore.readDecision();
    this.recordEvent('scheduler_started', persisted
      ? `Heartbeat scheduler initialized (last run ${ new Date(persisted).toISOString() })`
      : 'Heartbeat scheduler initialized');
    this.startScheduler();
  }

  // ── Public status API ──

  getStatus(): HeartbeatStatus {
    return {
      initialized:      this.initialized,
      isExecuting:      this.isExecuting,
      lastTriggerMs:    this.lastTriggerMs,
      schedulerRunning: this.schedulerId !== null,
      totalTriggers:    this.totalTriggers,
      totalErrors:      this.totalErrors,
      totalSkips:       this.totalSkips,
      consecutiveFailures: this.consecutiveFailures,
      uptimeMs:         this.startedAtMs > 0 ? Date.now() - this.startedAtMs : 0,
    };
  }

  getHistory(limit = 50): HeartbeatEvent[] {
    const filled = Math.min(this.eventCount, MAX_EVENT_HISTORY);
    const result: HeartbeatEvent[] = [];

    // Read from oldest to newest
    const start = filled < MAX_EVENT_HISTORY ? 0 : this.eventHead;
    for (let i = 0; i < filled; i++) {
      const idx = (start + i) % MAX_EVENT_HISTORY;
      const evt = this.eventBuffer[idx];
      if (evt) result.push(evt);
    }

    // Return only the most recent `limit` entries
    return result.slice(-limit);
  }

  private recordEvent(type: HeartbeatEventType, message: string, extra?: Partial<HeartbeatEvent>): void {
    const event: HeartbeatEvent = { ts: Date.now(), type, message, ...extra };
    this.eventBuffer[this.eventHead] = event;
    this.eventHead = (this.eventHead + 1) % MAX_EVENT_HISTORY;
    this.eventCount++;
  }

  /**
   * Acquire the continuous standing-shift caffeinate hold. Idempotent: the
   * transition guard means we only spawn/log on the disabled→enabled edge, so
   * calling this every minute from the scheduler is safe.
   */
  private acquireStandingCaffeine(): void {
    if (this.standingCaffeineHeld) return;
    startCaffeinate('heartbeat-standing');
    this.standingCaffeineHeld = true;
    this.recordEvent('sleep_prevention_started', 'Standing caffeinate held — prevents inter-cycle idle sleep while heartbeat is enabled');
  }

  /** Release the standing-shift hold (heartbeat disabled or service destroyed). */
  private releaseStandingCaffeine(): void {
    if (!this.standingCaffeineHeld) return;
    stopCaffeinate('heartbeat-standing');
    this.standingCaffeineHeld = false;
    this.recordEvent('sleep_prevention_stopped', 'Standing caffeinate released — heartbeat disabled or service stopped');
  }

  private startScheduler(): void {
    if (this.schedulerId) return;

    // Align to next full minute
    const msToNextMinute = 60000 - (Date.now() % 60000);
    this.alignTimerId = setTimeout(() => {
      this.alignTimerId = null;
      if (!this.initialized) return; // destroyed before timer fired
      this.checkAndMaybeTrigger();
      this.schedulerId = setInterval(() => this.checkAndMaybeTrigger(), 60000);
    }, msToNextMinute);

    console.log('[HeartbeatService] Scheduler running — checks every minute on the minute');
  }

  private async checkAndMaybeTrigger(): Promise<void> {
    try {
      // Run independently of the heartbeat enable/window settings. A disabled
      // autonomous operator must not make a crashing service invisible.
      await this.checkContainerHealth();
      const enabled = await SullaSettingsModel.get('heartbeatEnabled', false);
      if (!enabled) {
        this.totalSkips++;
        this.recordEvent('heartbeat_skipped', 'Heartbeat disabled in settings');

        // Let the Mac sleep again once the operator is off-shift.
        this.releaseStandingCaffeine();

        // Abort any in-flight heartbeat when disabled
        if (this.isExecuting && this.activeAbort) {
          console.log('[HeartbeatService] Heartbeat disabled while executing — aborting');
          this.activeAbort.abort();
          this.recordEvent('heartbeat_aborted', 'In-flight heartbeat aborted due to disable toggle');
        }
        return;
      }

      // Enabled → keep the operator standing. Held continuously (through the
      // window gate below too) so that if the Mac would otherwise idle-sleep
      // during an out-of-window stretch, the scheduler timer survives and the
      // next in-window minute still fires. scheduleWake() can't do this (root).
      this.acquireStandingCaffeine();

      // ── Time-window gate ──
      // Users who only want autonomous runs during certain hours (e.g.
      // 9am–5pm weekdays) set heartbeatWindow. Format is permissive:
      //   { days: [1,2,3,4,5], startHour: 9, endHour: 17, tz: "America/..." }
      // Any of days / startHour / endHour may be omitted; omitted means
      // "no restriction on that axis." tz defaults to the system tz.
      const windowRaw = await SullaSettingsModel.get('heartbeatWindow', null);
      if (windowRaw) {
        const inside = isInsideWindow(windowRaw);
        if (!inside) {
          this.totalSkips++;
          this.recordEvent('heartbeat_skipped', 'Outside configured time-window');
          return;
        }
      }

      const wake = this.isExecuting ? null : this.wakeRequested;
      let decision = this.paceDecision ?? await this.paceStateStore.readDecision();
      const savedDueAt = decision ? Date.parse(decision.nextDueAt) : Number.NaN;
      const decisionAt = decision ? Date.parse(decision.decidedAt) : Number.NaN;
      const isBlocked = decision?.mode === 'pause' || decision?.mode === 'hold';
      const dueBySavedDecision = Number.isFinite(savedDueAt) && savedDueAt <= Date.now();
      const staleDecisionAtDue = dueBySavedDecision && Number.isFinite(decisionAt) && Date.now() - decisionAt > 30 * 60_000;
      const needsDecision = !!wake || this.refreshPaceOnNextCheck || !decision || !Number.isFinite(savedDueAt) ||
        !Number.isFinite(decisionAt) || !this.lastTriggerMs || (!!isBlocked && dueBySavedDecision) || staleDecisionAtDue;
      if (needsDecision) {
        this.refreshPaceOnNextCheck = false;
        decision = await this.refreshPaceDecision();
      }
      if (!decision) return;
      this.paceDecision = decision;

      const due = !!wake || !this.lastTriggerMs || Date.parse(decision.nextDueAt) <= Date.now();
      if (decision.mode === 'pause' || decision.mode === 'hold') {
        // A manual/container wake cannot bypass a quota hold. Drop it; the
        // stored nextDueAt owns the next attempt after the block expires.
        if (wake) {
          this.wakeRequested = null;
          const reason = `Wake deferred by quota ${ decision.mode }: ${ decision.reason }`;
          this.recordEvent('heartbeat_skipped', reason);
          await this.recordSkippedWakeAudit(Date.now(), reason);
        }
        this.schedulePacedWake(decision);
        return;
      }

      if (due) {
        if (wake) this.wakeRequested = null;
        console.log(`[HeartbeatService] ⏰ Heartbeat ${ wake ? `woken (${ wake })` : `due (${ decision.intervalMinutes } min)` } — triggering`);
        this.recordEvent('scheduler_check', wake ? `Heartbeat woken early: ${ wake } — triggering` : `Heartbeat due (${ decision.intervalMinutes }min paced interval) — triggering`);
        await this.triggerHeartbeat();
      } else {
        this.schedulePacedWake(decision);
        const remainingMs = Math.max(0, Date.parse(decision.nextDueAt) - Date.now());
        this.recordEvent('scheduler_check', `Next heartbeat in ${ Math.ceil(remainingMs / 60000) }min (${ decision.mode }: ${ decision.reason })`);
      }
    } catch (err) {
      this.totalErrors++;
      const msg = err instanceof Error ? err.message : String(err);
      this.recordEvent('heartbeat_error', `Scheduler check failed: ${ msg }`, { error: msg });
      console.error('[HeartbeatService] Scheduler check failed:', err);
    }
  }

  private async checkContainerHealth(): Promise<void> {
    const listed = await runCommand('docker', ['ps', '-aq'], { timeoutMs: 15_000, maxOutputChars: 50_000, env: this.dockerEnv.buildEnv() });
    if (listed.exitCode !== 0) return;

    const ids = listed.stdout.split(/\s+/).map(value => value.trim()).filter(Boolean);
    const seen = new Set<string>();
    for (const id of ids) {
      const inspected = await runCommand('docker', ['inspect', '--format', '{{json .}}', id], { timeoutMs: 15_000, maxOutputChars: 100_000, env: this.dockerEnv.buildEnv() });
      if (inspected.exitCode !== 0) continue;
      let container: any;
      try { container = JSON.parse(inspected.stdout.trim()); } catch { continue; }
      const name = String(container.Name || id).replace(/^\//, '');
      seen.add(name);
      const state = container.State || {};
      const restartCount = Number(state.RestartCount || 0);
      const previousCount = this.containerRestartCounts.get(name);
      this.containerRestartCounts.set(name, restartCount);
      const restartIncreasing = previousCount !== undefined && restartCount > previousCount;
      let lastError = String(state.Error || '').trim();
      let heapError = false;

      const startedAtMs = Date.parse(String(state.StartedAt || ''));
      const withinStartGrace = Number.isFinite(startedAtMs) && (Date.now() - startedAtMs) < CONTAINER_START_GRACE_MS;
      const inStartupWindow = state.Health?.Status === 'starting' || withinStartGrace;

      if (state.OOMKilled || restartCount > 0 || restartIncreasing || state.Status === 'exited') {
        const logs = await runCommand('docker', ['logs', '--tail', '40', name], { timeoutMs: 15_000, maxOutputChars: 30_000, env: this.dockerEnv.buildEnv() });
        const lines = `${ logs.stdout }\n${ logs.stderr }`.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        const heapLine = [...lines].reverse().find(line => /(?:javascript\s+heap|heap)\s+out\s+of\s+memory|out\s+of\s+memory/i.test(line));
        if (heapLine) { heapError = true; lastError = heapLine; }
        else if (!lastError && lines.length) lastError = lines[lines.length - 1];
      }

      // A container still inside its start grace is allowed to restart
      // quietly; OOM/heap crashes are real regardless of boot phase.
      const unhealthy = Boolean(state.OOMKilled) || heapError || (!inStartupWindow && (restartCount >= 3 || restartIncreasing));
      if (!unhealthy) {
        this.containerAlerts.delete(name);
        continue;
      }
      if (this.containerAlerts.has(name)) continue;

      this.containerAlerts.add(name);
      const reason = state.OOMKilled ? 'OOMKilled' : heapError ? 'heap out of memory' : `restarting (${ restartCount } restarts)`;
      const detail = lastError || `container state: ${ state.Status || 'unknown' }`;
      const message = `Container ${ name } is unhealthy: ${ reason }; restart count ${ restartCount }; last error: ${ detail.slice(-500) }`;
      this.recordEvent('container_alert', message, { error: detail, meta: { container: name, restartCount, oomKilled: Boolean(state.OOMKilled) } });
      this.wakeRequested = `container alert: ${ name }`;
      try {
        const { getChromeApi } = await import('@pkg/main/chromeApi');
        await getChromeApi().notifications.create(`container-health-${ name }`, { title: `Sulla container alert: ${ name }`, message });
      } catch (error) {
        console.error('[HeartbeatService] Container alert notification failed:', error);
      }
    }

    for (const name of this.containerRestartCounts.keys()) {
      if (!seen.has(name)) {
        this.containerRestartCounts.delete(name);
        this.containerAlerts.delete(name);
      }
    }
  }

  private async triggerHeartbeat(): Promise<void> {
    if (this.isExecuting) {
      const reason = 'Heartbeat already executing — skipped';
      console.log('[HeartbeatService] Already executing — skip');
      this.totalSkips++;
      this.recordEvent('heartbeat_already_running', reason);
      await this.recordBusySkipAudit(reason);
      return;
    }

    this.isExecuting = true;
    this.totalTriggers++;
    const triggerStart = Date.now();
    this.lastTriggerMs = triggerStart;
    void SullaSettingsModel.set('heartbeatLastTriggerMs', this.lastTriggerMs, 'number');
    const runId = `heartbeat_${ triggerStart }`;
    const startedAt = new Date(triggerStart);
    const paceAtStart = this.paceDecision;
    const paceAudit = this.paceAuditFields(paceAtStart);
    let runState: { metadata?: Record<string, any> } | null = null;
    let actualProviderId: string | null = null;
    this.executionStartedMs = triggerStart;
    this.recordEvent('heartbeat_triggered', 'Heartbeat execution started');

    // Create abort controller for this execution
    this.activeAbort = new AbortController();
    const { signal } = this.activeAbort;

    try {
      await this.recordRunAudit({
        runId,
        startedAt,
        eventType: 'started',
        ...paceAudit,
      });

      // Prevent Mac from sleeping while the heartbeat agent works
      startCaffeinate('heartbeat');
      this.recordEvent('sleep_prevention_started', 'caffeinate acquired for heartbeat execution');

      // System prompt is now built by SystemPromptBuilder in HeartbeatNode.
      // The user message is just a timestamp trigger for the heartbeat cycle.
      const instructions = await SullaSettingsModel.get('heartbeatMobileInstructions', '');
      const fullPrompt = this.buildHeartbeatPrompt(
        instructions ? `Current instructions from the human (existing approval boundaries still apply):\n${ instructions }` : '',
        paceAtStart?.workSize ?? 1,
      );

      console.log('[HeartbeatService] Dispatching to HeartbeatGraph via GraphRegistry');

      const { GraphRegistry } = await import('./GraphRegistry');
      const { graph, state } = await GraphRegistry.getOrCreateOverlordGraph('heartbeat', fullPrompt);
      runState = state;

      const heartbeatRun = (state.metadata as any).heartbeatRun as HeartbeatRunProvenance | undefined;
      if (heartbeatRun?.skipReason) {
        this.totalSkips++;
        await this.recordSkippedWakeAudit(triggerStart, heartbeatRun.skipReason, runId, heartbeatRun);
        return;
      }
      if (heartbeatRun?.deferred) {
        this.totalSkips++;
        await this.recordSkippedWakeAudit(triggerStart, heartbeatRun.fallbackReason ?? 'heartbeat_route_temporarily_unavailable', runId, heartbeatRun);
        return;
      }

      // Reset for fresh run
      state.metadata.consecutiveSameNode = 0;
      state.metadata.iterations = 0;
      state.metadata.cycleComplete = false;
      state.metadata.waitingForUser = false;
      (state.metadata as any).agent = undefined;
      (state.metadata as any).agentLoopCount = 0;
      (state.metadata as any).abortSignal = signal;
      (state.metadata as any).heartbeatWakeStartedMs = triggerStart;
      (state.metadata as any).heartbeatIdleGuardFired = false;

      // Inject the prompt as a fresh user message
      state.messages = [{
        role:     'user',
        content:  fullPrompt,
        metadata: { source: 'heartbeat' },
      }];

      // Check abort before executing
      if (signal.aborted) {
        const durationMs = Date.now() - triggerStart;
        await this.recordRunAudit({
          runId,
          startedAt,
          completedAt: new Date(),
          durationMs,
          eventType: 'aborted',
          status: 'aborted',
          actualProvider: actualProviderId,
          ...paceAudit,
        });
        this.recordEvent('heartbeat_aborted', 'Heartbeat aborted before graph execution');
        return;
      }

      await graph.execute(state, 'input_handler');
      actualProviderId = this.actualProviderId(state);
      this.consecutiveFailures = 0;
      const durationMs = Date.now() - triggerStart;
      const agentMeta = (state.metadata as any).agent || {};
      const status = agentMeta.status || 'unknown';
      const loopCount = (state.metadata as any).agentLoopCount || 0;
      const projectsAudit = this.buildProjectsAudit(state);
      await this.recordRunAudit({
        runId,
        startedAt,
        completedAt:   new Date(),
        durationMs,
        eventType:     'completed',
        status,
        statusNote:    agentMeta.status_note || null,
        blockerReason: agentMeta.blocker_reason || null,
        cycleCount:    loopCount,
        actualProvider: actualProviderId,
        ...paceAudit,
        heartbeatRun:  (state.metadata as any).heartbeatRun ?? null,
        ...projectsAudit,
      });
      this.recordEvent('heartbeat_completed', `Completed in ${ Math.round(durationMs / 1000) }s — ${ loopCount } cycles, status: ${ status }`, {
        durationMs,
        meta: {
          cycleCount: loopCount,
          status,
          focus:     agentMeta.status_note || '',
          ...(projectsAudit ? { projects: projectsAudit } : {}),
        },
      });
      console.log('[HeartbeatService] Heartbeat graph execution completed');
    } catch (err) {
      if (signal.aborted) {
        const durationMs = Date.now() - triggerStart;
        actualProviderId = runState ? this.actualProviderId(runState) : actualProviderId;
        await this.recordRunAudit({
          runId,
          startedAt,
          completedAt: new Date(),
          durationMs,
          eventType:   'aborted',
          status:      'aborted',
          actualProvider: actualProviderId,
          ...paceAudit,
        });
        this.recordEvent('heartbeat_aborted', `Heartbeat aborted after ${ Math.round(durationMs / 1000) }s`, { durationMs });
        console.log('[HeartbeatService] Heartbeat execution aborted');
      } else {
        this.totalErrors++;
        this.consecutiveFailures++;
        const durationMs = Date.now() - triggerStart;
        const msg = err instanceof Error ? err.message : String(err);
        actualProviderId = runState ? this.actualProviderId(runState) : actualProviderId;
        await this.recordRunAudit({
          runId,
          startedAt,
          completedAt: new Date(),
          durationMs,
          eventType:   'error',
          status:      'error',
          error:       msg,
          actualProvider: actualProviderId,
          ...paceAudit,
        });
        this.recordEvent('heartbeat_error', `Execution failed after ${ Math.round(durationMs / 1000) }s: ${ msg }`, { durationMs, error: msg });
        console.error('[HeartbeatService] Heartbeat execution failed:', err);
        await this.escalateIfFailuresPersist(msg);
      }
    } finally {
      stopCaffeinate('heartbeat');
      this.recordEvent('sleep_prevention_stopped', 'caffeinate released after heartbeat execution');
      this.activeAbort = null;
      this.isExecuting = false;
      this.executionStartedMs = 0;
      try {
        const nextDecision = await this.refreshPaceDecision();
        this.paceDecision = nextDecision;
        this.schedulePacedWake(nextDecision);
      } catch (error) {
        this.recordEvent('heartbeat_error', `Could not refresh quota pace after run: ${ error instanceof Error ? error.message : String(error) }`);
      }
    }
  }

  private buildProjectsAudit(state: { metadata?: Record<string, any> }): HeartbeatProjectsAudit | null {
    const metadata = state.metadata || {};
    const snapshot = metadata.heartbeatProjectsSnapshot || {};
    const selectedTaskId = String(metadata.heartbeatSelectedTaskId || snapshot.taskId || '').trim();
    if (!selectedTaskId) return null;

    return {
      selectedTaskId,
      ...(snapshot.projectId ? { selectedProjectId: String(snapshot.projectId) } : {}),
      ...(snapshot.epicId ? { selectedEpicId: String(snapshot.epicId) } : {}),
      selectedTaskAssignee: snapshot.assignee ?? null,
      ...(snapshot.status ? { selectedTaskStatus: String(snapshot.status) } : {}),
      ...(snapshot.lastMovedAt ? { selectedTaskLastMovedAt: String(snapshot.lastMovedAt) } : {}),
    };
  }

  private async recordRunAudit(input: {
    runId: string;
    startedAt: Date;
    completedAt?: Date | null;
    durationMs?: number | null;
    eventType: 'started' | 'completed' | 'skipped' | 'error' | 'aborted';
    status?: string | null;
    statusNote?: string | null;
    blockerReason?: string | null;
    error?: string | null;
    cycleCount?: number | null;
    actualProvider?: string | null;
    quotaProvider?: string | null;
    paceMode?: HeartbeatQuotaPaceDecision['mode'] | null;
    paceReason?: string | null;
    quotaUsedPercent?: number | null;
    fairSharePercent?: number | null;
    projectedEndPercent?: number | null;
    nextIntervalMinutes?: number | null;
    workSize?: number | null;
    quotaDataState?: HeartbeatQuotaPaceDecision['dataState'] | null;
    quotaCapturedAt?: string | Date | null;
    heartbeatRun?: HeartbeatRunProvenance | null;
  } & HeartbeatProjectsAudit): Promise<void> {
    await HeartbeatRunAuditModel.record(input);
  }

  private createSkippedRunId(startedAtMs: number): string {
    this.auditRunSequence += 1;
    return `heartbeat_skip_${ startedAtMs }_${ this.auditRunSequence }`;
  }

  /**
   * Busy skips during one in-flight run share a single audit row (upserted by
   * run_id) carrying the skip count, so a long run leaves one "skipped" row
   * instead of one per scheduler tick.
   */
  private async recordBusySkipAudit(reason: string): Promise<void> {
    if (this.busySkipExecutionStartedMs !== this.executionStartedMs) {
      this.busySkipExecutionStartedMs = this.executionStartedMs;
      this.busySkipCount = 0;
      this.busySkipFirstAtMs = Date.now();
    }
    this.busySkipCount += 1;
    this.busySkipLastCompletedAtMs = Math.max(Date.now(), this.busySkipLastCompletedAtMs + 1);
    await this.recordRunAudit({
      runId:       `heartbeat_skip_busy_${ this.executionStartedMs }`,
      startedAt:   new Date(this.busySkipFirstAtMs),
      completedAt: new Date(this.busySkipLastCompletedAtMs),
      durationMs:  0,
      eventType:   'skipped',
      status:      'skipped',
      statusNote:  `${ reason } (${ this.busySkipCount }x during run started ${ new Date(this.executionStartedMs).toISOString() })`,
      ...this.paceAuditFields(this.paceDecision),
    });
  }

  private async recordSkippedWakeAudit(startedAtMs: number, reason: string, runId?: string, heartbeatRun?: HeartbeatRunProvenance): Promise<void> {
    const startedAt = new Date(startedAtMs);
    await this.recordRunAudit({
      runId: runId ?? this.createSkippedRunId(startedAtMs),
      startedAt,
      completedAt: new Date(),
      durationMs: 0,
      eventType: 'skipped',
      status: 'skipped',
      statusNote: reason,
      ...(heartbeatRun ? { heartbeatRun } : {}),
      ...this.paceAuditFields(this.paceDecision),
    });
  }

  private async refreshPaceDecision(): Promise<HeartbeatQuotaPaceDecision> {
    const storedState = await this.paceStateStore.readState();
    const providerReadout = await this.quotaReader.read().catch(() => ({
      providerId: null,
      weeklyWindow: null,
      fiveHourWindow: null,
      dataState: 'missing' as const,
      budgetPace: null,
    }));
    const sameProvider = storedState.providerId === providerReadout.providerId;
    const configuredInterval = Number(await SullaSettingsModel.get('heartbeatDelayMinutes', 15).catch(() => 15));
    const baseIntervalMinutes = Number.isFinite(configuredInterval) ? Math.max(1, configuredInterval) : 15;
    const decision = this.quotaPacer.decide({
      ...providerReadout,
      baseIntervalMinutes,
      currentIntervalMinutes: sameProvider ? storedState.lastIntervalMinutes ?? baseIntervalMinutes : baseIntervalMinutes,
      currentWorkSize: sameProvider ? storedState.lastWorkSize ?? 1 : 1,
      previousBurnEstimate: sameProvider ? storedState.previousBurnEstimate : null,
      previousSnapshot: sameProvider ? storedState.previousSnapshot : null,
      pauseUntil: sameProvider ? storedState.pauseUntil : null,
      holdUntil: sameProvider ? storedState.holdUntil : null,
      lastRunStartedAtMs: this.lastTriggerMs || null,
    });
    await this.paceStateStore.save({
      providerId: providerReadout.providerId,
      // The pacer advances this anchor only after it has enough elapsed time
      // to compute a new burn sample; persisting every readout freezes burn.
      previousSnapshot: decision.nextSnapshot,
      previousBurnEstimate: decision.burnEstimate,
      pauseUntil: decision.pauseUntil,
      holdUntil: decision.holdUntil,
      lastIntervalMinutes: decision.intervalMinutes,
      lastWorkSize: decision.workSize,
    }, decision);
    return decision;
  }

  private paceAuditFields(decision: HeartbeatQuotaPaceDecision | null): {
    quotaProvider?: string | null;
    paceMode?: HeartbeatQuotaPaceDecision['mode'];
    paceReason?: string;
    quotaUsedPercent?: number | null;
    fairSharePercent?: number | null;
    projectedEndPercent?: number | null;
    nextIntervalMinutes?: number;
    workSize?: number;
    quotaDataState?: HeartbeatQuotaPaceDecision['dataState'];
    quotaCapturedAt?: string | null;
  } {
    if (!decision) return {};
    return {
      quotaProvider: decision.providerId,
      paceMode: decision.mode,
      paceReason: decision.reason,
      quotaUsedPercent: decision.usedPercent,
      fairSharePercent: decision.fairSharePercent,
      projectedEndPercent: decision.projectedEndPercent,
      nextIntervalMinutes: decision.intervalMinutes,
      workSize: decision.workSize,
      quotaDataState: decision.dataState,
      quotaCapturedAt: decision.quotaCapturedAt,
    };
  }

  private actualProviderId(state: { metadata?: Record<string, any> }): string | null {
    const metadata = state.metadata ?? {};
    const raw = metadata.resolvedProvider ?? metadata.resolvedModelStatus?.provider;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    return this.quotaReader.canonicalProviderId(raw) || null;
  }

  private schedulePacedWake(decision: HeartbeatQuotaPaceDecision): void {
    const wakeAt = Date.parse(decision.nextDueAt);
    if (!Number.isFinite(wakeAt) || wakeAt <= Date.now()) return;
    if (decision.mode !== 'pause' && decision.mode !== 'hold' && decision.intervalMinutes <= 5) return;
    if (this.lastScheduledWakeAt === decision.nextDueAt) return;
    const nextHeartbeat = new Date(wakeAt);
    scheduleWake(nextHeartbeat);
    this.lastScheduledWakeAt = decision.nextDueAt;
    this.recordEvent('wake_scheduled', `Scheduled paced Mac wake for ${ nextHeartbeat.toLocaleTimeString() } (${ decision.mode })`);
  }

  /**
   * Escalate a run of dead cycles to the human. The 2026-08-14 provider
   * outage produced ~151 consecutive sub-second cycle failures over 43 hours
   * with zero notification — the routine digest watches workflow routines,
   * not this service, so nothing surfaced it. Delivery is the same
   * Electron-native path notify_user uses (no LLM provider in the loop),
   * because this must work precisely when every provider is down.
   */
  private async escalateIfFailuresPersist(lastError: string): Promise<void> {
    const n = this.consecutiveFailures;
    const firstFire = n === CONSECUTIVE_FAILURE_THRESHOLD;
    const rePing = n > CONSECUTIVE_FAILURE_THRESHOLD && n % CONSECUTIVE_FAILURE_RENOTIFY_EVERY === 0;
    if (!firstFire && !rePing) return;

    const title = 'Heartbeat operator is down';
    const message = `${ n } consecutive heartbeat cycle failures — last error: ${ lastError }`;
    try {
      const { getChromeApi } = await import('@pkg/main/chromeApi');
      await getChromeApi().notifications.create('heartbeat-consecutive-failures', { title, message });
      this.recordEvent('heartbeat_error', `${ n } consecutive cycle failures — user notified`, { error: lastError, meta: { consecutiveFailures: n } });
    } catch (notifyErr) {
      // A broken notification path must not mask the original cycle error.
      console.error('[HeartbeatService] Failure-streak notification failed:', notifyErr);
      this.recordEvent('heartbeat_error', `${ n } consecutive cycle failures — notification delivery failed`, { error: String(notifyErr), meta: { consecutiveFailures: n } });
    }
  }

  private buildHeartbeatPrompt(base: string, workSize = 1): string {
    const now = new Date();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const timeStr = now.toLocaleString('en-US', {
      timeZone: tz,
      weekday:  'long',
      year:     'numeric',
      month:    'long',
      day:      'numeric',
      hour:     '2-digit',
      minute:   '2-digit',
      hour12:   true,
    });

    const delegationLimit = Math.max(1, Math.min(4, Math.floor(workSize)));
    const directive = `This is your scheduled autonomous work time.

Current time: ${ timeStr }
Timezone: ${ tz }

This is your time to think, invent, and try. Read the north star and the idea lab, set aside anything waiting on your Human, brainstorm at least five fresh ideas that could move an active goal, and run a real reversible experiment on the best one. Record the idea, evidence, and verdict in the idea lab, then run the next one while time remains, unless you reached the delegation cap below. Do not end on "nothing changed"; when one lane is waiting, switch to a new idea.

Take on at most ${ delegationLimit } parallel delegations this wake; stop after ${ delegationLimit } delegations even if time remains.${ base ? `\n\n${ base }` : '' }`;

    return directive;
  }

  /**
   * Run at the next minute check instead of waiting out the interval (e.g. the
   * human just commented on a ticket). Still honours the enabled switch and the
   * time window; a request made during a run fires once that run ends.
   */
  requestWake(reason: string): void {
    if (!this.initialized) return;
    this.wakeRequested = reason;
    this.recordEvent('scheduler_check', `Early wake requested: ${ reason }`);
  }

  /** Call from UI after settings change to force immediate check */
  async forceCheck(): Promise<void> {
    if (!this.initialized) return;
    this.refreshPaceOnNextCheck = true;
    await this.checkAndMaybeTrigger();
  }

  /** powerMonitor suspend — remember when the machine went down. */
  handleSuspend(): void {
    if (!this.initialized) return;
    this.suspendStartedMs = Date.now();
    this.recordEvent('scheduler_check', 'System suspending');
  }

  /**
   * powerMonitor resume — the 60s setInterval freezes across sleep and is
   * unreliable after thaw. Relay already reconnects here; the standing shift
   * must too. A long sleep kills in-flight LLM sockets, so abort those and
   * let the delayed check start a fresh cycle.
   */
  async handleResume(): Promise<void> {
    if (!this.initialized) return;
    this.refreshPaceOnNextCheck = true;

    // Prefer the suspend stamp. macOS sometimes delivers resume without
    // suspend (clamshell, some lid events); fall back to how long the
    // current run has been latched so isExecuting cannot stay stuck.
    const now = Date.now();
    const stampedMs = this.suspendStartedMs > 0 ? now - this.suspendStartedMs : 0;
    const inferredMs = (this.isExecuting && this.executionStartedMs > 0)
      ? now - this.executionStartedMs
      : 0;
    const sleptMs = Math.max(stampedMs, inferredMs);
    const inferred = stampedMs === 0 && inferredMs > 0;
    this.suspendStartedMs = 0;
    const sleptMin = Math.round(sleptMs / 60000);
    this.recordEvent('scheduler_check', sleptMs > 0
      ? `System resumed after ${ sleptMin }min ${ inferred ? 'inferred ' : '' }sleep — forcing heartbeat check`
      : 'System resumed — forcing heartbeat check');

    const LONG_SLEEP_MS = 120_000;
    if (this.isExecuting && sleptMs > LONG_SLEEP_MS && this.activeAbort) {
      console.log(`[HeartbeatService] Aborting in-flight heartbeat after ${ sleptMin }min sleep`);
      this.activeAbort.abort();
      this.recordEvent('heartbeat_aborted', `In-flight heartbeat aborted after ${ sleptMin }min sleep`);
      setTimeout(() => {
        void this.checkAndMaybeTrigger();
      }, 2000);
      return;
    }

    await this.checkAndMaybeTrigger();
  }

  destroy(): void {
    this.initialized = false;
    // Drop the standing sleep-prevention hold so we don't leak a caffeinate
    // process across a service teardown/reinit.
    this.releaseStandingCaffeine();
    // Abort any in-flight execution
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.alignTimerId) {
      clearTimeout(this.alignTimerId);
      this.alignTimerId = null;
    }
    if (this.schedulerId) {
      clearInterval(this.schedulerId);
      this.schedulerId = null;
    }
  }
}

/**
 * Decide whether the current wall-clock time is inside the user-configured
 * heartbeat window. Accepts the raw settings value (may be a JSON string
 * from SullaSettingsModel or an already-parsed object).
 *
 * Shape:
 *   { days?: number[], startHour?: number, endHour?: number, tz?: string }
 * - days: 0–6 (Sun–Sat). Omit = any day.
 * - startHour / endHour: 0–24. If start < end, window is same-day. If start
 *   > end, window wraps midnight (e.g. 22→6). Omit both = any hour.
 * - tz: IANA tz. Defaults to system tz.
 *
 * Permissive on malformed input — returns true so a bad config doesn't
 * silently lock the heartbeat off forever.
 */
export function isInsideWindow(raw: unknown): boolean {
  try {
    let cfg: any = raw;
    if (typeof cfg === 'string') cfg = JSON.parse(cfg);
    if (!cfg || typeof cfg !== 'object') return true;

    const tz = typeof cfg.tz === 'string' && cfg.tz.length > 0 ? cfg.tz : undefined;
    const now = tzPartsOf(new Date(), tz);

    if (Array.isArray(cfg.days) && cfg.days.length > 0) {
      if (!cfg.days.includes(now.day)) return false;
    }

    const start = typeof cfg.startHour === 'number' ? cfg.startHour : null;
    const end   = typeof cfg.endHour === 'number' ? cfg.endHour : null;
    if (start !== null && end !== null) {
      const hr = now.hour;
      if (start <= end) {
        // Same-day: include start..end-1
        if (hr < start || hr >= end) return false;
      } else {
        // Wraps midnight: e.g. 22..6 = 22, 23, 0..5
        if (hr < start && hr >= end) return false;
      }
    }
    return true;
  } catch {
    return true;
  }
}

function tzPartsOf(d: Date, tz?: string): { hour: number; day: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday:  'short',
    hour:     '2-digit',
    hour12:   false,
  });
  const parts = fmt.formatToParts(d);
  const hourStr = parts.find(p => p.type === 'hour')?.value ?? String(d.getHours());
  const wk      = parts.find(p => p.type === 'weekday')?.value ?? '';
  const DAYMAP: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    hour: Math.max(0, Math.min(23, parseInt(hourStr, 10) || 0)),
    day:  DAYMAP[wk] ?? d.getDay(),
  };
}

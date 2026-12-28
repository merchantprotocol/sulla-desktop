// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.


import {
  defaultChatHeartbeatConfig, normalizeChatHeartbeatConfig,
  type ActiveChatHeartbeatView, type ChatHeartbeatBeat, type ChatHeartbeatConfig, type ChatHeartbeatStatus,
  type ChatHeartbeatStopReason,
} from '@pkg/shared/chatHeartbeat';

import type { ChatHeartbeatRecord, ChatHeartbeatRecordStore } from '../app/Repositories/ChatHeartbeatRepository';
import { ChatHeartbeatContractError, ChatHeartbeatContractPolicy, type ChatHeartbeatContractDraft } from './ChatHeartbeatContractPolicy';
import type { ChatHeartbeatDeliver, ChatHeartbeatJobTarget } from './ChatHeartbeatScheduler';
import { HeartbeatNoticeBuilder } from './HeartbeatNoticeBuilder';

export interface ChatHeartbeatRoute {
  channel: string;
  minimumMinutes?: number;
  target?: ChatHeartbeatJobTarget;
  /** Owning agent task / chat label, when the route resolver knows it. */
  label?: string | null;
  agentId?: string | null;
  /** Set when this thread must not get a heartbeat (e.g. a job thread whose task already ended). */
  refuse?: string;
}

/** Input accepted by configure(): a config plus the raw contract draft and stop details. */
export type ChatHeartbeatConfigureInput = Omit<Partial<ChatHeartbeatConfig>, 'contract'> & {
  contract?: ChatHeartbeatContractDraft | ChatHeartbeatConfig['contract'];
};

/** Live state of a job (and optionally one of its tasks) as the heartbeat sees it. */
export type ChatHeartbeatJobState = 'open' | 'terminal' | 'missing';

/** What restore needs to know about a thread that holds an enabled heartbeat. */
export interface ChatHeartbeatThreadState {
  status: 'open' | 'job_ended' | 'closed' | 'unknown';
  /** A job task this thread belongs to, when it was found by thread. */
  target?: ChatHeartbeatJobTarget;
  label?: string | null;
  agentId?: string | null;
}

type ChangeListener = (status: ChatHeartbeatStatus) => void;

interface Runtime {
  state?: ChatHeartbeatRecord;
  timer?: ReturnType<typeof setTimeout>;
  wake?: AbortController;
  busy?: boolean;
  writing?: boolean;
  coalescedWake?: boolean;
}

interface HeartbeatListener {
  status(value: ChatHeartbeatStatus): void;
  beat?(value: ChatHeartbeatBeat): void;
}

const RETRY_MS = 5_000;

/** The Desktop scheduler. Renderer attachment never starts, replaces or cancels a countdown. */
export class ChatHeartbeatAuthority {
  private static readonly MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
  private readonly threads = new Map<string, Runtime>();
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly listeners = new Map<string, Set<HeartbeatListener>>();
  private readonly changeListeners = new Set<ChangeListener>();
  private hydration?: Promise<void>;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private beatRecorder?: (beat: ChatHeartbeatBeat) => Promise<void> | void;

  constructor(private readonly store: ChatHeartbeatRecordStore, private readonly ports: {
    now(): number;
    setTimer?: typeof setTimeout;
    clearTimer?: typeof clearTimeout;
    isBusy(threadId: string): boolean;
    deliver: ChatHeartbeatDeliver;
    legacy(): Promise<ChatHeartbeatRecord[]>;
    setActive(threadId: string, active: boolean): void;
    pendingWait(target: ChatHeartbeatJobTarget): Promise<boolean>;
    /** Job / task liveness for owner and watched-job checks. Omitted: treated as unknown (kept). */
    jobState?(jobId: string, taskIndex?: number, threadId?: string): Promise<ChatHeartbeatJobState>;
    /** Restore-time thread check: closed chats and ended job threads lose their heartbeat. */
    threadState?(threadId: string): Promise<ChatHeartbeatThreadState>;
  }, private readonly notices = new HeartbeatNoticeBuilder(),
  private readonly policy = new ChatHeartbeatContractPolicy()) {
    this.setTimer = ports.setTimer ?? setTimeout;
    this.clearTimer = ports.clearTimer ?? clearTimeout;
  }

  /** Main-process persistence hook; independent of renderer subscriptions. */
  setBeatRecorder(recorder: (beat: ChatHeartbeatBeat) => Promise<void> | void): void {
    this.beatRecorder = recorder;
  }

  hydrate(): Promise<void> {
    this.hydration ??= this.load().catch(error => {
      this.hydration = undefined;
      throw error;
    });
    return this.hydration;
  }

  private async load(): Promise<void> {
    const records = new Map((await this.store.all()).map(record => [record.threadId, record]));
    for (const legacy of await this.ports.legacy()) {
      if (records.has(legacy.threadId)) continue;
      await this.store.save(legacy);
      records.set(legacy.threadId, legacy);
    }
    const now = this.ports.now();
    for (const [id, record] of records) {
      const runtime = this.runtime(id);
      // Deliver an overdue deadline once on recovery, then continue from now.
      // Old busy-state pauses have no deadline, so treat those as one due beat too.
      const deadlineElapsed = record.nextAt === null || record.nextAt <= now;
      const recoverDeadline = record.enabled && record.intervalMinutes !== null
        && (deadlineElapsed || record.paused === true);
      const recovered = recoverDeadline
        ? { ...record, paused: false, nextAt: deadlineElapsed ? now : record.nextAt }
        : record.paused
          ? { ...record, paused: false }
          : record;
      // One pass, one revision bump: legacy contract migration plus owner / watched-job / chat checks.
      const restored = record.enabled ? await this.restoreContract(recovered, now) : recovered;
      const state = restored === record ? record : { ...restored, revision: record.revision + 1 };
      if (state !== record) await this.store.save(state);
      runtime.state = state;
      this.ports.setActive(id, state.enabled && (state.expiresAt === null || state.expiresAt > now));
      this.arm(id, runtime);
    }
  }

  subscribe(threadId: string, listener: HeartbeatListener): () => void {
    const listeners = this.listeners.get(threadId) ?? new Set<HeartbeatListener>();
    this.listeners.set(threadId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(threadId);
    };
  }

  /** Fires after every committed change on any thread (Live Agents refresh). */
  onAnyChange(listener: ChangeListener): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener) };
  }

  /** Every enabled, unexpired heartbeat across chats and job threads. Labels fall back to the thread id. */
  async listActive(): Promise<ActiveChatHeartbeatView[]> {
    await this.hydrate();
    const now = this.ports.now();
    const views: ActiveChatHeartbeatView[] = [];
    for (const [threadId, runtime] of this.threads) {
      const state = runtime.state;
      if (!state?.enabled || state.intervalMinutes === null) continue;
      if (state.expiresAt !== null && state.expiresAt <= now) continue;
      const contract = state.contract ?? { done: ChatHeartbeatContractPolicy.LEGACY_DONE, maxMinutes: this.policy.defaultMaxMinutes, legacy: true };
      views.push({
        threadId,
        label: state.label?.trim() || threadId,
        agentId: state.agentId ?? null,
        ownerJobId: state.target?.jobId ?? null,
        ownerTaskIndex: state.target?.taskIndex ?? null,
        setBy: state.setBy ?? 'human',
        contract,
        intervalMinutes: state.intervalMinutes,
        startedAt: state.startedAt ?? state.changedAt,
        expiresAt: state.expiresAt ?? (state.startedAt ?? state.changedAt) + contract.maxMinutes * 60_000,
        nextAt: state.nextAt,
      });
    }
    return views.sort((a, b) => a.startedAt - b.startedAt);
  }

  /** Turns a heartbeat off with a recorded reason; a no-op returning current status when already off. */
  turnOff(threadId: string, reason: ChatHeartbeatStopReason, note?: string | null): Promise<ChatHeartbeatStatus> {
    return this.serial(threadId, async(runtime) => {
      const state = runtime.state;
      if (state?.enabled) await this.off(runtime, state, reason, note ?? null);
      return runtime.state ? this.status(runtime.state) : this.emptyStatus(threadId);
    });
  }

  /** A chat/tab conversation was closed or deleted: its heartbeat ends with it. */
  async clear(threadId: string, reason: ChatHeartbeatStopReason = 'chat_closed'): Promise<void> {
    if (!threadId) return;
    await this.hydrate();
    if (!this.threads.get(threadId)?.state?.enabled) return;
    await this.turnOff(threadId, reason);
  }

  /** A watched job reached a terminal state: every heartbeat watching it turns off. */
  async resolveWatchedJob(jobId: string): Promise<void> {
    await this.hydrate();
    const watching = [...this.threads].filter(([, runtime]) =>
      runtime.state?.enabled && runtime.state.contract?.watchJobId === jobId).map(([id]) => id);
    await Promise.all(watching.map(id => this.serial(id, async(runtime) => {
      const state = runtime.state;
      if (state?.enabled && state.contract?.watchJobId === jobId) await this.off(runtime, state, 'watched_job_resolved');
    })));
  }

  read(threadId: string): Promise<ChatHeartbeatStatus> {
    return this.serial(threadId, async(runtime) => {
      const state = runtime.state;
      if (state?.enabled && state.expiresAt !== null && state.expiresAt <= this.ports.now()) {
        // Project deadline state without writing or touching the timer. Expiry
        // owns the system tombstone; its forthcoming revision is not invented.
        return { ...this.status(state), enabled: false, intervalMinutes: null, nextAt: null, paused: false, stopReason: 'expired' };
      }
      return state ? this.status(state) : this.emptyStatus(threadId);
    });
  }

  private emptyStatus(threadId: string): ChatHeartbeatStatus {
    return {
      ...defaultChatHeartbeatConfig(), threadId, revision: 0, actor: null, changedAt: null,
      enabled: false, pending: false, nextAt: null, startedAt: null, expiresAt: null,
    };
  }

  /**
   * The one choke point for every heartbeat change (agent tool, composer IPC, remote web, mobile).
   * Enabling always produces a contract and a bounded window via ChatHeartbeatContractPolicy;
   * a caller-supplied expiresAt is ignored. Rejections throw ChatHeartbeatContractError.
   */
  configure(threadId: string, config: ChatHeartbeatConfigureInput,
    resolveRoute: () => Promise<ChatHeartbeatRoute>): Promise<ChatHeartbeatStatus> {
    return this.serial(threadId, async(runtime) => {
      const route = await resolveRoute();
      const { channel, target, minimumMinutes = 1 } = route;
      await this.expireIfDue(runtime);
      const previous = runtime.state;
      const now = this.ports.now();
      const requested = normalizeChatHeartbeatConfig({
        ...config, contract: undefined, message: config.message ?? previous?.message,
      } as Partial<ChatHeartbeatConfig>);
      const desiredInterval = requested.intervalMinutes === null ? null : Math.max(minimumMinutes, requested.intervalMinutes);
      const actor = requested.setBy ?? 'human';
      const label = route.label ?? previous?.label ?? null;
      const agentId = route.agentId ?? previous?.agentId ?? null;

      if (desiredInterval === null) {
        const stopReason = requested.stopReason ?? 'turned_off';
        const state: ChatHeartbeatRecord = {
          ...(previous ?? {}), ...requested, threadId, channel: previous?.channel ?? channel, target: previous?.target ?? target,
          label, agentId,
          contract: previous?.contract ?? null, intervalMinutes: null, enabled: false, paused: false, pending: false,
          nextAt: null, startedAt: null, expiresAt: null,
          stopReason: previous?.enabled ? stopReason : previous?.stopReason ?? null,
          stopNote: previous?.enabled ? requested.stopNote ?? null : previous?.stopNote ?? null,
          stoppedAt: previous?.enabled ? now : previous?.stoppedAt ?? null,
          revision: (previous?.revision ?? 0) + 1, changedAt: now, actor,
        };
        await this.commit(runtime, state);
        runtime.coalescedWake = false;
        return this.status(state);
      }

      if (route.refuse) throw new ChatHeartbeatContractError(route.refuse);
      const previousWindow = previous ? {
        enabled: previous.enabled, startedAt: previous.startedAt, contract: previous.contract ?? null,
      } : undefined;
      const window = actor === 'human'
        // A human never supplies a contract: a renewal keeps the running one, otherwise "Set by you in this chat".
        ? this.policy.humanWindow(previousWindow, now)
        : this.policy.agentWindow(this.policy.contractFrom(config.contract as ChatHeartbeatContractDraft | null | undefined), previousWindow, now);
      if (window.contract.watchJobId) await this.assertWatchable(window.contract.watchJobId);

      // A human edit of an agent's running heartbeat keeps the agent as setter, so its beats still
      // carry the agent's contract and the "report it met" command.
      const keepAgentSetter = actor === 'human' && previous?.enabled && previous.setBy && previous.setBy !== 'human'
        && window.contract.done !== ChatHeartbeatContractPolicy.HUMAN_DONE;
      const intervalMinutes = desiredInterval;
      const nextAt = previous?.enabled && previous.intervalMinutes === intervalMinutes && previous.nextAt !== null
          && previous.nextAt > now
        ? previous.nextAt : now + intervalMinutes * 60_000;
      const state: ChatHeartbeatRecord = {
        ...requested, ...(keepAgentSetter ? { setBy: previous?.setBy } : {}),
        threadId, channel, target, label, agentId, intervalMinutes, enabled: true,
        paused: false, pending: false, nextAt,
        contract: window.contract, startedAt: window.startedAt, expiresAt: window.expiresAt,
        stopReason: null, stopNote: null, stoppedAt: null,
        revision: (previous?.revision ?? 0) + 1, changedAt: now, actor,
      };
      await this.commit(runtime, state);
      runtime.coalescedWake = false;
      return this.status(state);
    });
  }

  private async assertWatchable(jobId: string): Promise<void> {
    if (!this.ports.jobState) return;
    const state = await this.ports.jobState(jobId).catch(() => 'missing' as const);
    if (state === 'missing') {
      throw new ChatHeartbeatContractError(`contract.watchJobId "${ jobId }" is not a known job. Use the jobId that spawn_agent returned, or leave watchJobId out.`);
    }
    if (state === 'terminal') {
      throw new ChatHeartbeatContractError(`contract.watchJobId "${ jobId }" has already finished, so there is nothing to watch. Report the contract met or set the heartbeat without watchJobId.`);
    }
  }

  /**
   * Restore-time contract pass for one enabled record: migrates a contract-less row, then turns it
   * off when its owner job ended, its watched job resolved, or its chat was closed. Returns the
   * same object when nothing changed.
   */
  private async restoreContract(record: ChatHeartbeatRecord, now: number): Promise<ChatHeartbeatRecord> {
    let state = record;
    const migration = this.policy.migrate(state, now);
    if (migration) state = { ...state, contract: migration.contract, expiresAt: migration.expiresAt, startedAt: state.startedAt ?? now };
    const stop = (stopReason: ChatHeartbeatStopReason): ChatHeartbeatRecord => ({
      ...state, enabled: false, intervalMinutes: null, nextAt: null, paused: false, pending: false,
      startedAt: null, expiresAt: null, stopReason, stopNote: null, stoppedAt: now, actor: 'system', changedAt: now,
    });
    try {
      if (state.target && this.ports.jobState) {
        const owner = await this.ports.jobState(state.target.jobId, state.target.taskIndex, state.threadId);
        if (owner !== 'open') return stop('owner_job_ended');
      } else if (this.ports.threadState) {
        const thread = await this.ports.threadState(state.threadId);
        if (thread.status === 'job_ended') return stop('owner_job_ended');
        if (thread.status === 'closed') return stop('chat_closed');
        // Adopt an open task found by thread so its end clears this heartbeat later.
        if (thread.target) state = { ...state, target: thread.target };
        if (thread.label && !state.label) state = { ...state, label: thread.label, agentId: thread.agentId ?? state.agentId ?? null };
      }
      const watched = state.contract?.watchJobId;
      if (watched && this.ports.jobState && await this.ports.jobState(watched) !== 'open') return stop('watched_job_resolved');
    } catch (error) {
      // An unreadable job/thread keeps the (now bounded) heartbeat rather than guessing it ended.
      console.warn(`[ChatHeartbeat] restore check failed for thread ${ record.threadId }:`, error);
    }
    return state;
  }

  /** Called by the execution owner, not by renderer playback or tab lifecycle. */
  activity(threadId: string, busy: boolean): void {
    const runtime = this.threads.get(threadId);
    if (!runtime || runtime.busy === busy) return;
    runtime.busy = busy;
    if (!runtime.state?.enabled) return;
    void this.serial(threadId, current => this.advance(threadId, current, false))
      .catch(error => this.retry(threadId, runtime, error));
  }

  /**
   * The task that runs on this thread ended. Its heartbeat ends too, including one whose owner
   * target was never captured (route lookup failed at set time); a heartbeat bound to a different
   * job is left alone.
   */
  settle(threadId: string, target: ChatHeartbeatJobTarget): Promise<void> {
    return this.serial(threadId, async(runtime) => {
      const state = runtime.state;
      const owned = !state?.target || (state.target.jobId === target.jobId && state.target.taskIndex === target.taskIndex);
      if (state?.enabled && owned) await this.off(runtime, state, 'owner_job_ended');
    });
  }

  private async serial<T>(id: string, action: (runtime: Runtime) => Promise<T>): Promise<T> {
    const prior = this.operations.get(id);
    const next = (async() => {
      await prior?.catch(() => undefined);
      await this.hydrate();
      return action(this.runtime(id));
    })();
    this.operations.set(id, next);
    try { return await next } finally {
      if (this.operations.get(id) === next) this.operations.delete(id);
      if (!this.threads.get(id)?.state && !this.operations.has(id)) this.threads.delete(id);
    }
  }

  private runtime(id: string): Runtime {
    const value = this.threads.get(id) ?? {};
    this.threads.set(id, value);
    return value;
  }

  private status({ channel: _channel, target: _target, label: _label, agentId: _agentId, ...status }: ChatHeartbeatRecord): ChatHeartbeatStatus {
    return status;
  }

  private async commit(runtime: Runtime, state: ChatHeartbeatRecord, invalidate = true): Promise<void> {
    runtime.writing = true;
    try {
      await this.store.save(state);
      if (invalidate) runtime.wake?.abort();
      const before = runtime.state;
      runtime.state = state;
      this.ports.setActive(state.threadId, state.enabled && (state.expiresAt === null || state.expiresAt > this.ports.now()));
      this.arm(state.threadId, runtime);
      for (const listener of this.listeners.get(state.threadId) ?? []) {
        try { listener.status(this.status(state)) } catch (error) { console.warn('[ChatHeartbeat] status listener failed:', error) }
      }
      // Live Agents only shows what a row looks like; a beat's nextAt advance is not a list change.
      for (const listener of this.listChanged(before, state) ? this.changeListeners : []) {
        try { listener(this.status(state)) } catch (error) { console.warn('[ChatHeartbeat] change listener failed:', error) }
      }
    } finally {
      runtime.writing = false;
    }
  }

  private async off(runtime: Runtime, state: ChatHeartbeatRecord, stopReason: ChatHeartbeatStopReason,
    stopNote: string | null = null): Promise<void> {
    const now = this.ports.now();
    await this.commit(runtime, {
      ...state, enabled: false, intervalMinutes: null, nextAt: null, paused: false,
      startedAt: null, expiresAt: null, stopReason, stopNote, stoppedAt: now,
      actor: 'system', changedAt: now, revision: state.revision + 1,
    });
  }

  private async expireIfDue(runtime: Runtime): Promise<void> {
    const state = runtime.state;
    if (!state?.enabled || state.expiresAt === null || state.expiresAt > this.ports.now()) return;
    await this.off(runtime, state, 'expired');
    // Exactly one final notice; it runs outside the serial queue so a slow wake never blocks it.
    void this.deliverExpiredNotice(state).catch(error =>
      console.warn(`[ChatHeartbeat] expiry notice failed for thread ${ state.threadId }:`, error));
  }

  private async deliverExpiredNotice(state: ChatHeartbeatRecord): Promise<void> {
    const interval = state.intervalMinutes ?? 1;
    const message = this.notices.buildMessage({
      message: 'Heartbeat expired.', intervalMinutes: interval, startedAt: state.startedAt ?? state.changedAt,
      expiresAt: state.expiresAt, setBy: state.setBy, contract: state.contract, autoOff: true, now: this.ports.now(),
    });
    await this.ports.deliver(state.channel, state.threadId, message, interval, state.target, { final: true });
  }

  private arm(id: string, runtime: Runtime, retryMs?: number): void {
    if (runtime.timer) this.clearTimer(runtime.timer);
    runtime.timer = undefined;
    const state = runtime.state;
    if (!state?.enabled || state.intervalMinutes === null) return;
    const now = this.ports.now();
    const due = retryMs !== undefined ? now + retryMs
      : Math.min(state.expiresAt ?? Infinity, state.nextAt ?? now + state.intervalMinutes * 60_000);
    const delay = Math.min(Math.max(0, due - now), ChatHeartbeatAuthority.MAX_TIMER_DELAY_MS);
    const timer = this.setTimer(() => {
      if (runtime.timer !== timer) return;
      runtime.timer = undefined;
      if (due > this.ports.now()) {
        this.arm(id, runtime);
        return;
      }
      void this.serial(id, current => this.advance(id, current, true))
        .catch(error => this.retry(id, runtime, error));
    }, delay);
    runtime.timer = timer;
    timer.unref?.();
  }

  private retry(id: string, runtime: Runtime, error: unknown): void {
    console.warn('[ChatHeartbeat] schedule update failed:', error);
    this.arm(id, runtime, RETRY_MS);
  }

  private async advance(id: string, runtime: Runtime, tick: boolean): Promise<void> {
    await this.expireIfDue(runtime);
    const state = runtime.state;
    if (!state?.enabled || state.intervalMinutes === null) return;
    const now = this.ports.now();
    const intervalMs = state.intervalMinutes * 60_000;
    if (runtime.wake) {
      if (tick && state.nextAt !== null && state.nextAt <= now) {
        runtime.coalescedWake = true;
        const nextAt = this.nextDeadline(state.nextAt, now, intervalMs);
        await this.commit(runtime, { ...state, paused: false, nextAt, revision: state.revision + 1 }, false);
      } else this.arm(id, runtime);
      return;
    }
    if (state.nextAt === null) {
      await this.commit(runtime, { ...state, paused: false, nextAt: now + intervalMs, revision: state.revision + 1 }, false);
      return;
    }
    if (!tick || state.nextAt > now) return this.arm(id, runtime);
    // A watched-job event can be missed (race with configure, pruned job): re-check before each beat.
    if (await this.watchedJobDone(state)) {
      await this.off(runtime, state, 'watched_job_resolved');
      return;
    }

    // Keep cadence anchored to the due deadline. If the timer was delayed long
    // enough to cross another interval, skip catch-up and re-arm from now.
    const nextAt = this.nextDeadline(state.nextAt, now, intervalMs);
    await this.commit(runtime, { ...state, paused: false, nextAt, revision: state.revision + 1 }, false);
    runtime.coalescedWake = false;
    this.dispatch(id, runtime, state);
  }

  private listChanged(before: ChatHeartbeatRecord | null | undefined, after: ChatHeartbeatRecord): boolean {
    const view = (state: ChatHeartbeatRecord | null | undefined) => JSON.stringify(state ? [
      state.enabled, state.intervalMinutes, state.expiresAt, state.startedAt, state.contract ?? null, state.label ?? null,
      state.setBy ?? null, state.paused,
    ] : null);
    return view(before) !== view(after);
  }

  private async watchedJobDone(state: ChatHeartbeatRecord): Promise<boolean> {
    const jobId = state.contract?.watchJobId;
    if (!jobId || !this.ports.jobState) return false;
    const jobState = await this.ports.jobState(jobId).catch(() => 'open' as const);
    return jobState === 'terminal' || jobState === 'missing';
  }

  private nextDeadline(deadline: number, now: number, intervalMs: number): number {
    const nextAt = deadline + intervalMs;
    return nextAt > now ? nextAt : now + intervalMs;
  }

  private dispatch(id: string, runtime: Runtime, state: ChatHeartbeatRecord): void {
    const token = new AbortController();
    runtime.wake = token;
    this.arm(id, runtime);
    void this.wake(id, runtime, state, token).catch(error => this.retry(id, runtime, error));
  }

  private async wake(id: string, runtime: Runtime, state: ChatHeartbeatRecord, token: AbortController): Promise<void> {
    const current = () => runtime.wake === token && !token.signal.aborted && !!runtime.state?.enabled
      && !runtime.writing && (state.expiresAt === null || this.ports.now() < state.expiresAt);
    const canDispatch = () => current();
    const busy = runtime.busy === true || this.ports.isBusy(id);
    const interval = state.intervalMinutes!;
    let terminal = false;
    try {
      const pendingWait = state.target ? await this.ports.pendingWait(state.target).catch(() => false) : false;
      if (!canDispatch()) return;
      const message = this.notices.buildMessage({
        message: state.message, intervalMinutes: interval, startedAt: state.startedAt ?? state.changedAt,
        expiresAt: state.expiresAt, setBy: state.setBy, pendingWait, contract: state.contract, now: this.ports.now(),
      });
      const createdAt = this.ports.now();
      const result = await this.ports.deliver(state.channel, id, message, interval, state.target, {
        canDispatch, readinessSignal: token.signal, busy, actor: state.actor, changedAt: state.changedAt,
      });
      terminal = typeof result !== 'boolean' && result.terminal === true;
      const accepted = typeof result === 'boolean' ? result : result.delivered || result.queued === true;
      if (current() && accepted) {
        const beat: ChatHeartbeatBeat = {
          id: `heartbeat:${ encodeURIComponent(id) }:${ createdAt }`,
          threadId: id,
          createdAt,
          intervalMinutes: interval,
          message,
        };
        try {
          const recording = this.beatRecorder?.(beat);
          if (recording && typeof (recording as Promise<void>).catch === 'function') {
            void (recording as Promise<void>).catch(error => console.warn('[ChatHeartbeat] beat history append failed:', error));
          }
        } catch (error) {
          console.warn('[ChatHeartbeat] beat history append failed:', error);
        }
        for (const listener of this.listeners.get(id) ?? []) {
          listener.beat?.(beat);
        }
      }
    } catch (error) {
      console.warn('[ChatHeartbeat] skipped failed wake:', error);
    } finally {
      await this.serial(id, async(active) => {
        if (active.wake !== token) return;
        active.wake = undefined;
        if (terminal && !token.signal.aborted && active.state?.enabled) await this.off(active, active.state, 'owner_job_ended');
        else if (active.coalescedWake && !token.signal.aborted && active.state?.enabled) {
          active.coalescedWake = false;
          this.dispatch(id, active, active.state);
        } else await this.advance(id, active, false);
      });
    }
  }
}

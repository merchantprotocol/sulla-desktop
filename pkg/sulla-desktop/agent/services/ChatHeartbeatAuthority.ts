// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.


import {
  defaultChatHeartbeatConfig, normalizeChatHeartbeatConfig,
  type ChatHeartbeatBeat, type ChatHeartbeatConfig, type ChatHeartbeatStatus,
} from '@pkg/shared/chatHeartbeat';

import type { ChatHeartbeatRecord, ChatHeartbeatRecordStore } from '../app/Repositories/ChatHeartbeatRepository';
import type { ChatHeartbeatDeliver, ChatHeartbeatJobTarget } from './ChatHeartbeatScheduler';
import { HeartbeatNoticeBuilder } from './HeartbeatNoticeBuilder';

export interface ChatHeartbeatRoute {
  channel: string;
  minimumMinutes?: number;
  target?: ChatHeartbeatJobTarget;
}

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
  }, private readonly notices = new HeartbeatNoticeBuilder()) {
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
      const state = recoverDeadline
        ? { ...record, paused: false, nextAt: deadlineElapsed ? now : record.nextAt, revision: record.revision + 1 }
        : record.paused
          ? { ...record, paused: false, revision: record.revision + 1 }
          : record;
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

  read(threadId: string): Promise<ChatHeartbeatStatus> {
    return this.serial(threadId, async(runtime) => {
      const state = runtime.state;
      if (state?.enabled && state.expiresAt !== null && state.expiresAt <= this.ports.now()) {
        // Project deadline state without writing or touching the timer. Expiry
        // owns the system tombstone; its forthcoming revision is not invented.
        return { ...this.status(state), enabled: false, intervalMinutes: null, nextAt: null, paused: false };
      }
      return state ? this.status(state) : {
        ...defaultChatHeartbeatConfig(), threadId, revision: 0, actor: null, changedAt: null,
        enabled: false, pending: false, nextAt: null, startedAt: null, expiresAt: null,
      };
    });
  }

  configure(threadId: string, config: Partial<ChatHeartbeatConfig>,
    resolveRoute: () => Promise<ChatHeartbeatRoute>): Promise<ChatHeartbeatStatus> {
    return this.serial(threadId, async(runtime) => {
      const { channel, target, minimumMinutes = 1 } = await resolveRoute();
      await this.expireIfDue(runtime);
      const previous = runtime.state;
      const now = this.ports.now();
      const requested = normalizeChatHeartbeatConfig({ ...config, message: config.message ?? previous?.message });
      const desiredInterval = requested.intervalMinutes === null ? null : Math.max(minimumMinutes, requested.intervalMinutes);
      const requestedExpiry = Object.prototype.hasOwnProperty.call(config, 'expiresAt')
        ? requested.expiresAt ?? null
        : previous?.enabled ? previous.expiresAt : null;
      const enabled = desiredInterval !== null && (requestedExpiry === null || requestedExpiry > now);
      const intervalMinutes = enabled ? desiredInterval : null;
      const expiresAt = enabled ? requestedExpiry : null;
      const startedAt = !enabled ? null
        : previous?.enabled ? previous.startedAt ?? requested.startedAt ?? now : requested.startedAt ?? now;
      const nextAt = intervalMinutes === null ? null
        : previous?.enabled && previous.intervalMinutes === intervalMinutes && previous.nextAt !== null
            && previous.nextAt > now
          ? previous.nextAt : now + intervalMinutes * 60_000;
      const state: ChatHeartbeatRecord = {
        ...requested, threadId, channel, target, intervalMinutes, enabled, paused: false, pending: false, nextAt,
        startedAt,
        expiresAt,
        revision: (previous?.revision ?? 0) + 1, changedAt: now, actor: requested.setBy ?? 'human',
      };
      await this.commit(runtime, state);
      runtime.coalescedWake = false;
      return this.status(state);
    });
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

  settle(threadId: string, target: ChatHeartbeatJobTarget): Promise<void> {
    return this.serial(threadId, async(runtime) => {
      const state = runtime.state;
      if (state?.enabled && state.target?.jobId === target.jobId && state.target.taskIndex === target.taskIndex) {
        await this.off(runtime, state);
      }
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

  private status({ channel: _channel, target: _target, ...status }: ChatHeartbeatRecord): ChatHeartbeatStatus {
    return status;
  }

  private async commit(runtime: Runtime, state: ChatHeartbeatRecord, invalidate = true): Promise<void> {
    runtime.writing = true;
    try {
      await this.store.save(state);
      if (invalidate) runtime.wake?.abort();
      runtime.state = state;
      this.ports.setActive(state.threadId, state.enabled && (state.expiresAt === null || state.expiresAt > this.ports.now()));
      this.arm(state.threadId, runtime);
      for (const listener of this.listeners.get(state.threadId) ?? []) {
        try { listener.status(this.status(state)) } catch (error) { console.warn('[ChatHeartbeat] status listener failed:', error) }
      }
    } finally {
      runtime.writing = false;
    }
  }

  private async off(runtime: Runtime, state: ChatHeartbeatRecord): Promise<void> {
    await this.commit(runtime, {
      ...state, enabled: false, intervalMinutes: null, nextAt: null, paused: false,
      actor: 'system', changedAt: this.ports.now(), revision: state.revision + 1,
    });
  }

  private async expireIfDue(runtime: Runtime): Promise<void> {
    const state = runtime.state;
    if (state?.enabled && state.expiresAt !== null && state.expiresAt <= this.ports.now()) await this.off(runtime, state);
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

    // Keep cadence anchored to the due deadline. If the timer was delayed long
    // enough to cross another interval, skip catch-up and re-arm from now.
    const nextAt = this.nextDeadline(state.nextAt, now, intervalMs);
    await this.commit(runtime, { ...state, paused: false, nextAt, revision: state.revision + 1 }, false);
    runtime.coalescedWake = false;
    this.dispatch(id, runtime, state);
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
        expiresAt: state.expiresAt, setBy: state.setBy, pendingWait,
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
        if (terminal && !token.signal.aborted && active.state?.enabled) await this.off(active, active.state);
        else if (active.coalescedWake && !token.signal.aborted && active.state?.enabled) {
          active.coalescedWake = false;
          this.dispatch(id, active, active.state);
        } else await this.advance(id, active, false);
      });
    }
  }
}

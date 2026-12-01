// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.


import {
  CHAT_HEARTBEAT_JOB_MIN_INTERVAL_MINUTES, CHAT_HEARTBEAT_MAX_DURATION_MS,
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
}

interface HeartbeatListener {
  status(value: ChatHeartbeatStatus): void;
  beat?(value: ChatHeartbeatBeat): void;
}

const RETRY_MS = 5_000;

/** The Desktop scheduler. Renderer attachment never starts, replaces or cancels a countdown. */
export class ChatHeartbeatAuthority {
  private readonly threads = new Map<string, Runtime>();
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly listeners = new Map<string, Set<HeartbeatListener>>();
  private hydration?: Promise<void>;

  constructor(private readonly store: ChatHeartbeatRecordStore, private readonly ports: {
    now(): number;
    isBusy(threadId: string): boolean;
    deliver: ChatHeartbeatDeliver;
    legacy(): Promise<ChatHeartbeatRecord[]>;
    setActive(threadId: string, active: boolean): void;
    pendingWait(target: ChatHeartbeatJobTarget): Promise<boolean>;
  }, private readonly notices = new HeartbeatNoticeBuilder()) {}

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
    for (const [id, record] of records) {
      const runtime = this.runtime(id);
      // Only a future countdown survives restart. Elapsed or in-flight ticks
      // are dropped and start a new idle interval when the runtime is eligible.
      runtime.state = record.nextAt !== null && record.nextAt <= this.ports.now()
        ? { ...record, nextAt: null } : record;
      this.ports.setActive(id, record.enabled && (record.expiresAt ?? 0) > this.ports.now());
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
      const intervalMinutes = requested.intervalMinutes === null ? null
        : Math.max(target ? CHAT_HEARTBEAT_JOB_MIN_INTERVAL_MINUTES : minimumMinutes, requested.intervalMinutes);
      const enabled = intervalMinutes !== null;
      const paused = enabled && (runtime.busy === true || this.ports.isBusy(threadId) || !!runtime.wake);
      const nextAt = intervalMinutes === null || paused ? null
        : previous?.enabled && previous.intervalMinutes === intervalMinutes && previous.nextAt !== null
          ? previous.nextAt : now + intervalMinutes * 60_000;
      const state: ChatHeartbeatRecord = {
        ...requested, threadId, channel, target, intervalMinutes, enabled, paused, pending: false, nextAt,
        startedAt: enabled && !previous?.enabled ? now : previous?.startedAt ?? null,
        expiresAt: enabled && !previous?.enabled ? now + CHAT_HEARTBEAT_MAX_DURATION_MS : previous?.expiresAt ?? null,
        revision: (previous?.revision ?? 0) + 1, changedAt: now, actor: requested.setBy ?? 'human',
      };
      await this.commit(runtime, state);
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
      this.ports.setActive(state.threadId, state.enabled);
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
    if (runtime.timer) clearTimeout(runtime.timer);
    runtime.timer = undefined;
    const state = runtime.state;
    if (!state?.enabled || state.expiresAt === null) return;
    const now = this.ports.now();
    const due = retryMs !== undefined ? now + retryMs
      : Math.min(state.expiresAt, runtime.wake ? Infinity : state.nextAt ?? now + 1_000);
    runtime.timer = setTimeout(() => {
      runtime.timer = undefined;
      void this.serial(id, current => this.advance(id, current, true))
        .catch(error => this.retry(id, runtime, error));
    }, Math.max(0, due - now));
    runtime.timer.unref?.();
  }

  private retry(id: string, runtime: Runtime, error: unknown): void {
    console.warn('[ChatHeartbeat] schedule update failed:', error);
    this.arm(id, runtime, RETRY_MS);
  }

  private async advance(id: string, runtime: Runtime, tick: boolean): Promise<void> {
    await this.expireIfDue(runtime);
    const state = runtime.state;
    if (!state?.enabled || state.intervalMinutes === null) return;
    const busy = runtime.busy === true || this.ports.isBusy(id);
    if (runtime.wake) return this.arm(id, runtime);
    if (busy || state.nextAt === null || (!tick && state.paused)) {
      const nextAt = busy ? null : this.ports.now() + state.intervalMinutes * 60_000;
      if (nextAt !== state.nextAt || busy !== !!state.paused) {
        await this.commit(runtime, { ...state, paused: busy, nextAt, revision: state.revision + 1 });
      } else this.arm(id, runtime);
      return;
    }
    if (!tick || state.nextAt > this.ports.now()) return this.arm(id, runtime);

    // Persist consumption before starting asynchronous delivery. A crashed or offline
    // process never replays an in-flight tick, and a replacement version fences it.
    const token = new AbortController();
    runtime.wake = token;
    try {
      await this.commit(runtime, { ...state, nextAt: null, revision: state.revision + 1 }, false);
    } catch (error) {
      runtime.wake = undefined;
      throw error;
    }
    void this.wake(id, runtime, state, token).catch(error => this.retry(id, runtime, error));
  }

  private async wake(id: string, runtime: Runtime, state: ChatHeartbeatRecord, token: AbortController): Promise<void> {
    const current = () => runtime.wake === token && !token.signal.aborted && !!runtime.state?.enabled
      && !runtime.writing && this.ports.now() < (state.expiresAt ?? 0);
    const readinessDeadline = this.ports.now() + 15_000;
    const readinessSignal = AbortSignal.any([token.signal, AbortSignal.timeout(15_000)]);
    const canDispatch = () => current() && !readinessSignal.aborted && this.ports.now() < readinessDeadline
      && !runtime.busy && !this.ports.isBusy(id);
    const interval = state.intervalMinutes!;
    let terminal = false;
    try {
      const pendingWait = state.target ? await this.ports.pendingWait(state.target).catch(() => false) : false;
      if (!canDispatch()) return;
      const message = this.notices.buildMessage({
        message: state.message, intervalMinutes: interval, startedAt: state.changedAt,
        expiresAt: state.expiresAt!, setBy: state.setBy, pendingWait,
      });
      const result = await this.ports.deliver(state.channel, id, message, interval, state.target, {
        canDispatch, readinessSignal, actor: state.actor, changedAt: state.changedAt,
      });
      terminal = typeof result !== 'boolean' && result.terminal === true;
      if (current() && (typeof result === 'boolean' ? result : result.delivered)) {
        for (const listener of this.listeners.get(id) ?? []) {
          listener.beat?.({ threadId: id, createdAt: this.ports.now(), intervalMinutes: interval, message });
        }
      }
    } catch (error) {
      console.warn('[ChatHeartbeat] skipped failed wake:', error);
    } finally {
      await this.serial(id, async(active) => {
        if (active.wake !== token) return;
        active.wake = undefined;
        if (terminal && !token.signal.aborted && active.state?.enabled) await this.off(active, active.state);
        else await this.advance(id, active, false);
      });
    }
  }
}

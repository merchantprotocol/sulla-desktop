/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { shallowRef } from 'vue';

import type { StatusRollupItem } from './StatusRollupQueue';

export interface StatusRollupGhost {
  readonly id: number;
  readonly item: StatusRollupItem;
  readonly dx: number;
  readonly dy: number;
  readonly durationMs: number;
}

type TimerHandle = ReturnType<typeof setTimeout>;

export interface StatusRollupGhostTimers {
  set(callback: () => void, milliseconds: number): TimerHandle;
  clear(handle: TimerHandle): void;
}

/**
 * Exiting status lines. A spaced-out status floats up on its own drift and
 * 1.5-2.6 s lifetime, then is forgotten. A burst can never pile up or linger:
 * only the newest two ghosts are kept, older ones drop at once, and while
 * events keep arriving every ghost exits fast so only the live line remains.
 */
export class StatusRollupGhostPool {
  static readonly maxGhosts = 2;
  static readonly reducedMotionMs = 260;
  /** Another exit within this window means a burst is in progress. */
  static readonly burstWindowMs = 250;
  static readonly burstExitMs = 450;

  readonly ghosts = shallowRef<readonly StatusRollupGhost[]>([]);
  private readonly timers = new Map<number, TimerHandle>();
  private readonly createdAt = new Map<number, number>();
  private readonly deadlines = new Map<number, number>();
  private lastAddAt: number | null = null;
  private nextId = 0;

  public constructor(
    private readonly scheduler: StatusRollupGhostTimers = {
      set: (callback, milliseconds) => setTimeout(callback, milliseconds),
      clear: handle => clearTimeout(handle),
    },
    private readonly random: () => number = Math.random,
    private readonly limit = StatusRollupGhostPool.maxGhosts,
    private readonly now: () => number = Date.now,
  ) {}

  add(item: StatusRollupItem, reducedMotion: boolean): StatusRollupGhost {
    const at = this.now();
    const burst = this.lastAddAt !== null && at - this.lastAddAt < StatusRollupGhostPool.burstWindowMs;
    this.lastAddAt = at;
    const id = ++this.nextId;
    const ghost: StatusRollupGhost = reducedMotion
      ? { id, item, dx: 0, dy: 0, durationMs: StatusRollupGhostPool.reducedMotionMs }
      : {
        id,
        item,
        dx: (this.random() * 2 - 1) * 18,
        dy: 22 + this.random() * 30,
        durationMs: burst ? StatusRollupGhostPool.burstExitMs : Math.round(1_500 + this.random() * 1_100),
      };
    const survivors = burst ? this.hurry(this.ghosts.value, at) : this.ghosts.value;
    const kept = [...survivors, ghost];
    const dropped = kept.slice(0, Math.max(0, kept.length - this.limit));
    for (const old of dropped) { this.cancel(old.id); this.createdAt.delete(old.id); }
    this.ghosts.value = kept.slice(dropped.length);
    this.createdAt.set(id, at);
    this.schedule(ghost, at);
    return ghost;
  }

  remove(id: number): void {
    this.cancel(id);
    this.createdAt.delete(id);
    if (this.ghosts.value.some(ghost => ghost.id === id)) {
      this.ghosts.value = this.ghosts.value.filter(ghost => ghost.id !== id);
    }
  }

  /** Reduced motion: in-flight ghosts stop drifting and fade out quickly in place. */
  reduceMotion(): void {
    const at = this.now();
    this.ghosts.value = this.ghosts.value.map(ghost => {
      this.cancel(ghost.id);
      const reduced = { ...ghost, dx: 0, dy: 0, durationMs: StatusRollupGhostPool.reducedMotionMs };
      this.createdAt.set(ghost.id, at);
      this.schedule(reduced, at);
      return reduced;
    });
  }

  clear(): void {
    for (const handle of this.timers.values()) this.scheduler.clear(handle);
    this.timers.clear();
    this.createdAt.clear();
    this.deadlines.clear();
    this.lastAddAt = null;
    this.ghosts.value = [];
  }

  /** During a burst, in-flight ghosts finish their fade within the fast exit instead of floating on. */
  private hurry(ghosts: readonly StatusRollupGhost[], at: number): StatusRollupGhost[] {
    return ghosts.map(ghost => {
      const deadline = this.deadlines.get(ghost.id) ?? at;
      const fastDeadline = at + StatusRollupGhostPool.burstExitMs;
      if (deadline <= fastDeadline) return ghost;
      const startedAt = this.createdAt.get(ghost.id) ?? at;
      this.cancel(ghost.id);
      const hurried = { ...ghost, durationMs: fastDeadline - startedAt };
      this.schedule(hurried, startedAt);
      return hurried;
    });
  }

  private schedule(ghost: StatusRollupGhost, startedAt: number): void {
    const deadline = startedAt + ghost.durationMs;
    this.deadlines.set(ghost.id, deadline);
    this.timers.set(ghost.id, this.scheduler.set(() => this.remove(ghost.id), Math.max(0, deadline - this.now())));
  }

  private cancel(id: number): void {
    const handle = this.timers.get(id);
    if (handle !== undefined) this.scheduler.clear(handle);
    this.timers.delete(id);
    this.deadlines.delete(id);
  }
}

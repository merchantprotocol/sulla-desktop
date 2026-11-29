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
 * Exiting status lines. Each ghost floats up on its own drift and lifetime and
 * is then forgotten. A burst can never pile up: only the newest few ghosts are
 * kept and older ones are dropped at once.
 */
export class StatusRollupGhostPool {
  static readonly maxGhosts = 4;
  static readonly reducedMotionMs = 260;

  readonly ghosts = shallowRef<readonly StatusRollupGhost[]>([]);
  private readonly timers = new Map<number, TimerHandle>();
  private nextId = 0;

  public constructor(
    private readonly scheduler: StatusRollupGhostTimers = {
      set: (callback, milliseconds) => setTimeout(callback, milliseconds),
      clear: handle => clearTimeout(handle),
    },
    private readonly random: () => number = Math.random,
    private readonly limit = StatusRollupGhostPool.maxGhosts,
  ) {}

  add(item: StatusRollupItem, reducedMotion: boolean): StatusRollupGhost {
    const id = ++this.nextId;
    const ghost: StatusRollupGhost = reducedMotion
      ? { id, item, dx: 0, dy: 0, durationMs: StatusRollupGhostPool.reducedMotionMs }
      : {
        id,
        item,
        dx: (this.random() * 2 - 1) * 18,
        dy: 22 + this.random() * 30,
        durationMs: Math.round(1_500 + this.random() * 1_100),
      };
    const kept = [...this.ghosts.value, ghost];
    const dropped = kept.slice(0, Math.max(0, kept.length - this.limit));
    for (const old of dropped) this.cancel(old.id);
    this.ghosts.value = kept.slice(dropped.length);
    this.schedule(ghost);
    return ghost;
  }

  remove(id: number): void {
    this.cancel(id);
    if (this.ghosts.value.some(ghost => ghost.id === id)) {
      this.ghosts.value = this.ghosts.value.filter(ghost => ghost.id !== id);
    }
  }

  /** Reduced motion: in-flight ghosts stop drifting and fade out quickly in place. */
  reduceMotion(): void {
    this.ghosts.value = this.ghosts.value.map(ghost => {
      this.cancel(ghost.id);
      const reduced = { ...ghost, dx: 0, dy: 0, durationMs: StatusRollupGhostPool.reducedMotionMs };
      this.schedule(reduced);
      return reduced;
    });
  }

  clear(): void {
    for (const handle of this.timers.values()) this.scheduler.clear(handle);
    this.timers.clear();
    this.ghosts.value = [];
  }

  private schedule(ghost: StatusRollupGhost): void {
    this.timers.set(ghost.id, this.scheduler.set(() => this.remove(ghost.id), ghost.durationMs));
  }

  private cancel(id: number): void {
    const handle = this.timers.get(id);
    if (handle !== undefined) this.scheduler.clear(handle);
    this.timers.delete(id);
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WakeAdmissionLaunchKind, WakeAdmissionMemoryWaitReason } from './WakeAdmissionTypes';

/** One caller awaiting a queued start. Each waiter keeps its own start callback and settles on its own. */
export interface WakeStartWaiter {
  readonly signal: AbortSignal;
  readonly onMemoryWait?: (waiting: boolean, reason?: WakeAdmissionMemoryWaitReason) => void;
  memoryWaitNotified: boolean;
  memoryWaitReason?: WakeAdmissionMemoryWaitReason;
  abortListener?: () => void;
  start(signal: AbortSignal): unknown;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

/**
 * One queue position. Every waiter that enqueues with the same key joins this entry,
 * so a job or thread is queued once no matter how many times its start is requested.
 * The entry owns one physical slot from admission until all its waiters settle.
 */
export class WakeStartEntry {
  state: 'queued' | 'starting' | 'complete' | 'cancelled' = 'queued';
  slotHeld = false;
  /** Clock time after which the drainer reclaims this entry's slot. */
  holdDeadlineMs = Number.POSITIVE_INFINITY;
  private readonly members: WakeStartWaiter[] = [];
  /** Admitted waiters whose own start has not begun yet (state 'starting'). */
  private readonly starters: WakeStartWaiter[] = [];

  constructor(
    readonly key: string | undefined,
    readonly sequence: number,
    readonly kind: WakeAdmissionLaunchKind,
  ) {}

  get waiters(): readonly WakeStartWaiter[] {
    return this.members;
  }

  get empty(): boolean {
    return this.members.length === 0;
  }

  /** True only when every waiter has aborted: one waiter's abort never drops the others. */
  get abandoned(): boolean {
    return this.members.every(waiter => waiter.signal.aborted);
  }

  add(waiter: WakeStartWaiter): void {
    this.members.push(waiter);
  }

  remove(waiter: WakeStartWaiter): boolean {
    const index = this.members.indexOf(waiter);
    if (index < 0) return false;
    this.members.splice(index, 1);
    return true;
  }

  /** Admission: move every queued waiter into the start line and return them. */
  beginStarting(): readonly WakeStartWaiter[] {
    this.starters.push(...this.members.splice(0));
    return this.starters;
  }

  /** The next admitted waiter to start, in join order. */
  nextStarter(): WakeStartWaiter | undefined {
    return this.starters.shift();
  }

  removeStarter(waiter: WakeStartWaiter): boolean {
    const index = this.starters.indexOf(waiter);
    if (index < 0) return false;
    this.starters.splice(index, 1);
    return true;
  }

  /** Detach every admitted waiter not yet started (slot reclaimed); the caller requeues them. */
  takeStarters(): WakeStartWaiter[] {
    return this.starters.splice(0);
  }

  /** Detach every waiter at once (launch or shutdown); the caller settles them. */
  takeAll(): WakeStartWaiter[] {
    return this.members.splice(0);
  }
}

/** The single FIFO of background starts. A key maps to at most one queued entry. */
export class WakeStartQueue {
  private readonly entries: WakeStartEntry[] = [];
  private readonly byKey = new Map<string, WakeStartEntry>();

  get length(): number {
    return this.entries.length;
  }

  get head(): WakeStartEntry | undefined {
    return this.entries[0];
  }

  /** The queued entry for this key, if one is still waiting. */
  find(key: string | undefined): WakeStartEntry | undefined {
    if (key === undefined) return undefined;
    const entry = this.byKey.get(key);
    return entry?.state === 'queued' ? entry : undefined;
  }

  push(entry: WakeStartEntry): void {
    this.entries.push(entry);
    if (entry.key !== undefined) this.byKey.set(entry.key, entry);
  }

  remove(entry: WakeStartEntry): boolean {
    const index = this.entries.indexOf(entry);
    if (index < 0) return false;
    this.entries.splice(index, 1);
    if (entry.key !== undefined && this.byKey.get(entry.key) === entry) this.byKey.delete(entry.key);
    return true;
  }

  /** Remove and return every entry, in FIFO order. */
  drain(): WakeStartEntry[] {
    this.byKey.clear();
    return this.entries.splice(0);
  }

  [Symbol.iterator](): Iterator<WakeStartEntry> {
    return this.entries[Symbol.iterator]();
  }
}

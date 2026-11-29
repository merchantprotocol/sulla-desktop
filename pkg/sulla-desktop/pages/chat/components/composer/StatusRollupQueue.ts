/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */

export type StatusRollupUrgency = 'normal' | 'needs-you' | 'failed';
export type StatusRollupAgentRole = 'root' | 'manager' | 'worker' | 'reviewer';
export type StatusRollupKind = 'read' | 'edit' | 'run' | 'agent' | 'status' | 'thought' | 'reply' | 'tool';
export type StatusRollupPhase = 'start' | 'result';

/** A plain-text, already thread-scoped check-in supplied by the chat presenter. */
export interface StatusRollupItem {
  readonly key: string;
  readonly threadId: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly lane?: string;
  /** Short action label shown between the agent name and the activity text. */
  readonly kind?: StatusRollupKind;
  /** Start/result pairing for glow depth tracking; never used as rendered content. */
  readonly phase?: StatusRollupPhase;
  readonly correlationId?: string;
  readonly text: string;
  /** Unix epoch milliseconds. */
  readonly observedAt: number;
  /** Persisted tool start/result timestamps; observation time may be later. */
  readonly startedAt?: number;
  readonly endedAt?: number;
  /** Clears an agent's active tool step when its row becomes terminal. */
  readonly agentTerminal?: boolean;
  /** A stable thought-key revision; update an active thought without replaying an expired one. */
  readonly updateOnly?: boolean;
  readonly urgency?: StatusRollupUrgency;
  readonly role?: StatusRollupAgentRole;
}

export interface StatusRollupShownEvent {
  readonly key: string;
  readonly agentId: string;
  readonly threadId: string;
  readonly role?: StatusRollupAgentRole;
  readonly kind?: StatusRollupKind;
  readonly phase?: StatusRollupPhase;
  readonly correlationId?: string;
}

interface QueuedStatusRollupItem {
  readonly item: StatusRollupItem;
  readonly sequence: number;
}

interface VisibleStatusRollupItem {
  readonly item: StatusRollupItem;
  readonly holdUntil: number;
}

/**
 * Bounded status-snippet scheduler. Time is supplied by callers so queue policy
 * can be verified deterministically without timers or a browser environment.
 */
export class StatusRollupQueue {
  static readonly quietGapMs = 1_200;
  static readonly busyGapMs = 250;
  static readonly maximumDrainMs = 3_000;
  static readonly urgentHoldMs = 2_600;
  static readonly historyLimit = 6;
  private static readonly dedupeKeyLimit = 4_096;
  private static readonly textLimit = 180;
  private static readonly labelLimit = 80;

  private threadId = '';
  private acceptingItems = true;
  private queued: QueuedStatusRollupItem[] = [];
  private visible: VisibleStatusRollupItem | null = null;
  private lastShownAt: number | null = null;
  private burstGapMs: number | null = null;
  private sequence = 0;
  private readonly seenKeys = new Set<string>();
  private historyItems: StatusRollupItem[] = [];

  get current(): StatusRollupItem | null {
    return this.visible?.item ?? null;
  }

  get history(): readonly StatusRollupItem[] {
    return [...this.historyItems];
  }

  get pending(): readonly StatusRollupItem[] {
    return this.queued.map(entry => entry.item);
  }

  /** Typewrite only a single item after its batch has left no backlog behind. */
  shouldAnimateTypewriter(shownCount: number): boolean {
    return shownCount === 1 && this.queued.length === 0;
  }

  reset(threadId: string): void {
    this.threadId = threadId;
    this.acceptingItems = true;
    this.clear();
  }

  /** Clears all UI state and rejects late source events until the next run starts. */
  endRun(): void {
    this.acceptingItems = false;
    this.clear();
  }

  clear(): void {
    this.queued = [];
    this.visible = null;
    this.lastShownAt = null;
    this.burstGapMs = null;
    this.sequence = 0;
    this.seenKeys.clear();
    this.historyItems = [];
  }

  /** Sanitizes input for text-only rendering, rejecting items from other chats. */
  present(item: StatusRollupItem | null | undefined, threadId: string, now: number): StatusRollupItem | null {
    if (!item || !threadId || item.threadId !== threadId || !item.key || !item.agentId) return null;
    const agentName = this.cleanLabel(item.agentName);
    const text = this.cleanText(item.text);
    if (!agentName || !text) return null;

    return {
      key: item.key,
      threadId,
      agentId: item.agentId,
      agentName,
      ...(item.lane ? { lane: this.cleanLabel(item.lane) } : {}),
      ...(item.kind ? { kind: item.kind } : {}),
      ...(item.phase ? { phase: item.phase } : {}),
      ...(item.correlationId ? { correlationId: item.correlationId } : {}),
      text,
      observedAt: Number.isFinite(item.observedAt) ? item.observedAt : now,
      ...(Number.isFinite(item.startedAt) ? { startedAt: item.startedAt } : {}),
      ...(Number.isFinite(item.endedAt) ? { endedAt: item.endedAt } : {}),
      ...(item.agentTerminal ? { agentTerminal: true } : {}),
      ...(item.updateOnly ? { updateOnly: true } : {}),
      urgency: this.normalizeUrgency(item.urgency),
      role: this.normalizeRole(item.role),
    };
  }

  /**
   * Tracks unique observed events and queues every eligible item. The queue is
   * intentionally lossless: only repeated stable keys are collapsed.
   */
  observe(
    items: readonly StatusRollupItem[],
    threadId: string,
    now: number,
    displayedItem: StatusRollupItem | null = null,
  ): void {
    if (threadId !== this.threadId) this.reset(threadId);
    if (!this.acceptingItems) return;
    const startingLength = this.queued.length;
    const ordered = [...items]
      .filter(item => item.threadId === threadId)
      .sort((left, right) => left.observedAt - right.observedAt);

    for (const source of ordered) {
      const item = this.present(source, threadId, now);
      if (!item) continue;

      const alreadyQueuedOrVisible = this.updateExistingItem(item);
      if (item.updateOnly || alreadyQueuedOrVisible || this.seenKeys.has(item.key)) continue;
      this.rememberKey(item.key);

      this.historyItems.unshift(item);
      this.historyItems = this.historyItems.slice(0, StatusRollupQueue.historyLimit);

      const shown = this.visible?.item ?? displayedItem;
      if (shown?.key === item.key) continue;
      this.queued.push({ item, sequence: ++this.sequence });
    }
    const added = this.queued.length - startingLength;
    if (added > 0 && this.queued.length > 1) {
      const paceForBurst = Math.min(StatusRollupQueue.busyGapMs,
        StatusRollupQueue.maximumDrainMs / this.queued.length);
      this.burstGapMs = Math.min(this.burstGapMs ?? paceForBurst, paceForBurst);
    }
  }

  /** Seeds an idle/thread-switched roll-up from its newest scoped check-in, regardless of age. */
  seed(items: readonly StatusRollupItem[], threadId: string, now: number): StatusRollupItem | null {
    // A single initial item can render during setup/SSR; with a real backlog,
    // keep FIFO playback intact instead of jumping to the newest event.
    if (!this.acceptingItems || this.visible || !threadId || this.queued.length > 1) return this.current;
    const newest = [...items]
      .filter(item => item.threadId === threadId)
      .sort((left, right) => right.observedAt - left.observedAt)[0];
    const item = this.present(newest, threadId, now);
    if (!item) return null;
    this.rememberKey(item.key);
    this.queued = this.queued.filter(entry => entry.item.key !== item.key);
    const holdMs = this.isUrgent(item) ? StatusRollupQueue.urgentHoldMs : 0;
    this.visible = { item, holdUntil: now + holdMs };
    this.lastShownAt = now;
    return item;
  }

  /**
   * Advances the queue by fakeable epoch time. Quiet updates have a relaxed
   * cadence; a burst drains at a pace calculated to fit in roughly three seconds.
   * Urgent items jump ahead of normal work and keep their full reading hold.
   */
  pump(now: number, paused = false): StatusRollupItem | null {
    return this.pumpItems(now, paused, 1)[0] ?? null;
  }

  /** Returns every event whose burst slot elapsed since the previous UI tick. */
  pumpDue(now: number, paused = false): StatusRollupItem[] {
    return this.pumpItems(now, paused, Number.POSITIVE_INFINITY);
  }

  private pumpItems(now: number, paused: boolean, limit: number): StatusRollupItem[] {
    if (paused || this.queued.length === 0) return [];
    const items: StatusRollupItem[] = [];
    while (items.length < limit && this.queued.length > 0) {
      const urgentIndex = this.queued.findIndex(entry => this.isUrgent(entry.item));
      const currentUrgent = Boolean(this.visible && this.isUrgent(this.visible.item));
      if (currentUrgent && now < this.visible!.holdUntil) break;

      let dueAt = this.lastShownAt === null
        ? now
        : this.lastShownAt + (this.burstGapMs ?? StatusRollupQueue.quietGapMs);
      if (currentUrgent) dueAt = Math.max(dueAt, this.visible!.holdUntil);
      else if (urgentIndex >= 0) dueAt = now;
      if (dueAt > now) break;

      const next = this.queued.splice(urgentIndex >= 0 ? urgentIndex : 0, 1)[0];
      if (!next) break;
      const shownAt = this.isUrgent(next.item) ? now : dueAt;
      const holdMs = this.isUrgent(next.item) ? StatusRollupQueue.urgentHoldMs : 0;
      this.visible = { item: next.item, holdUntil: shownAt + holdMs };
      this.lastShownAt = shownAt;
      items.push(next.item);
      if (this.queued.length === 0) this.burstGapMs = null;
    }
    return items;
  }

  private isUrgent(item: StatusRollupItem): boolean {
    return item.urgency === 'needs-you' || item.urgency === 'failed';
  }

  private rememberKey(key: string): void {
    this.seenKeys.add(key);
    if (this.seenKeys.size > StatusRollupQueue.dedupeKeyLimit) {
      const oldest = this.seenKeys.values().next().value;
      if (oldest) this.seenKeys.delete(oldest);
    }
  }

  private updateExistingItem(item: StatusRollupItem): boolean {
    let found = false;
    if (this.visible?.item.key === item.key) {
      found = true;
      if (item.kind === 'thought') this.visible = { ...this.visible, item };
    }
    const queuedIndex = this.queued.findIndex(entry => entry.item.key === item.key);
    if (queuedIndex >= 0) {
      found = true;
      if (item.kind === 'thought') {
        this.queued[queuedIndex] = { ...this.queued[queuedIndex]!, item };
      }
    }
    const historyIndex = this.historyItems.findIndex(entry => entry.key === item.key);
    if (historyIndex >= 0) {
      found = true;
      if (item.kind === 'thought') {
        const updated = [...this.historyItems];
        updated[historyIndex] = item;
        this.historyItems = updated;
      }
    }
    return found;
  }

  private cleanText(value: string): string {
    return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, StatusRollupQueue.textLimit);
  }

  private cleanLabel(value: string): string {
    return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, StatusRollupQueue.labelLimit);
  }

  private normalizeUrgency(value: StatusRollupUrgency | undefined): StatusRollupUrgency {
    return value === 'needs-you' || value === 'failed' ? value : 'normal';
  }

  private normalizeRole(value: StatusRollupAgentRole | undefined): StatusRollupAgentRole {
    return value === 'root' || value === 'manager' || value === 'reviewer' ? value : 'worker';
  }
}

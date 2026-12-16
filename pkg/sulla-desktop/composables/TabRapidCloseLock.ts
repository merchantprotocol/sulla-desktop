// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface RapidCloseClock {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * Chrome-style rapid-close width lock.
 * Closing a non-rightmost tab with the mouse freezes remaining tab widths so the next close button
 * slides directly under the cursor. Closing the rightmost tab unlocks immediately. Widths unlock
 * ~250ms after the pointer leaves the tab strip, or immediately on keyboard, resize, drag, or new tab.
 */
export class TabRapidCloseLock {
  private widths: Map<string, number> | null = null;
  private leaveTimer: unknown = undefined;

  constructor(
    private readonly clock: RapidCloseClock,
    private readonly onChange: () => void = () => {},
    private readonly unlockDelayMs = 250,
  ) {}

  get isLocked(): boolean {
    return this.widths !== null && this.widths.size > 0;
  }

  get lockedWidths(): ReadonlyMap<string, number> | undefined {
    return this.widths && this.widths.size > 0 ? this.widths : undefined;
  }

  onMouseClose(
    closedTabId: string,
    orderedTabIds: readonly string[],
    currentWidths: ReadonlyMap<string, number>,
    allLockableTabIds: readonly string[] = orderedTabIds,
    trigger: 'button' | 'middle' = 'button',
  ): void {
    const rightmostScope = trigger === 'middle' ? allLockableTabIds : orderedTabIds;
    const closedIndex = rightmostScope.indexOf(closedTabId);

    if (closedIndex < 0) return;
    this.cancelLeaveTimer();

    // Closing the rightmost tab unlocks immediately so the new rightmost close button shifts under the cursor.
    if (closedIndex === rightmostScope.length - 1) {
      this.unlock();
      return;
    }

    const next = new Map<string, number>();

    if (this.widths) {
      for (const [id, width] of this.widths) {
        if (id !== closedTabId && allLockableTabIds.includes(id)) next.set(id, width);
      }
      for (const id of allLockableTabIds) {
        if (id !== closedTabId && !next.has(id)) {
          const width = currentWidths.get(id);

          if (width !== undefined && width > 0) next.set(id, width);
        }
      }
    } else {
      for (const id of allLockableTabIds) {
        if (id === closedTabId) continue;
        const width = currentWidths.get(id);

        if (width !== undefined && width > 0) next.set(id, width);
      }
    }

    this.widths = next.size > 0 ? next : null;
    this.onChange();
  }

  onPointerLeaveStrip(): void {
    if (!this.isLocked) return;
    this.cancelLeaveTimer();
    this.leaveTimer = this.clock.setTimeout(() => {
      this.leaveTimer = undefined;
      this.unlock();
    }, this.unlockDelayMs);
  }

  onPointerEnterStrip(): void {
    this.cancelLeaveTimer();
  }

  unlock(): void {
    this.cancelLeaveTimer();
    if (!this.widths) return;
    this.widths = null;
    this.onChange();
  }

  dispose(): void {
    this.cancelLeaveTimer();
    this.widths = null;
  }

  private cancelLeaveTimer(): void {
    if (this.leaveTimer !== undefined) {
      this.clock.clearTimeout(this.leaveTimer);
      this.leaveTimer = undefined;
    }
  }
}

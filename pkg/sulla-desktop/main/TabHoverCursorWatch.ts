// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface TabHoverRect {
  x:      number;
  y:      number;
  width:  number;
  height: number;
}

export interface TabHoverWatchZone {
  tabRect:    TabHoverRect;
  popupRect?: TabHoverRect;
}

export interface TabHoverCursorClock {
  setInterval(callback: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

function pointInRect(cursor: { x: number; y: number }, rect: TabHoverRect): boolean {
  // Half-open pixel box [x, x + width) x [y, y + height): main rounds outward, so x + width is the first pixel outside.
  return cursor.x >= rect.x && cursor.x < rect.x + rect.width &&
    cursor.y >= rect.y && cursor.y < rect.y + rect.height;
}

function bridgeRect(tabRect: TabHoverRect, popupRect: TabHoverRect): TabHoverRect | undefined {
  const left = Math.min(tabRect.x, popupRect.x);
  const right = Math.max(tabRect.x + tabRect.width, popupRect.x + popupRect.width);
  const width = right - left;

  if (width <= 0) return undefined;

  const tabBottom = tabRect.y + tabRect.height;
  const popupBottom = popupRect.y + popupRect.height;

  if (popupRect.y >= tabBottom) {
    const height = popupRect.y - tabBottom;

    return height > 0 ? { x: left, y: tabBottom, width, height } : undefined;
  }
  if (tabRect.y >= popupBottom) {
    const height = tabRect.y - popupBottom;

    return height > 0 ? { x: left, y: popupBottom, width, height } : undefined;
  }
  return undefined;
}

/**
 * Dismisses a visible tab-hover card when the pointer leaves the source tab,
 * the vertical bridge corridor, and the interactive hover card itself.
 * Pauses cursor-leave dismissal while the user is actively inline-renaming.
 */
export class TabHoverCursorWatch {
  private timer: unknown;
  private polling = false;
  private paused = false;
  private active?: { zone: TabHoverWatchZone; canRemainVisible: () => boolean };

  constructor(
    private readonly getCursor: () => { x: number; y: number },
    private readonly clock: TabHoverCursorClock,
    private readonly onLeave: () => void,
    private readonly intervalMs = 100,
  ) {}

  start(target: TabHoverRect | TabHoverWatchZone, canRemainVisible: () => boolean): void {
    this.stop();
    const zone: TabHoverWatchZone = 'tabRect' in target ? target : { tabRect: target };

    this.active = { zone, canRemainVisible };
    this.paused = false;
    this.timer = this.clock.setInterval(() => this.check(), this.intervalMs);
    this.polling = true;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  updatePopupRect(popupRect: TabHoverRect): void {
    if (this.active) this.active.zone.popupRect = popupRect;
  }

  stop(): void {
    if (this.polling) this.clock.clearInterval(this.timer);
    this.timer = undefined;
    this.polling = false;
    this.paused = false;
    this.active = undefined;
  }

  private check(): void {
    const active = this.active;

    if (!active) return;
    if (!active.canRemainVisible()) {
      this.dismiss();
      return;
    }
    if (this.paused) return;

    const cursor = this.getCursor();

    if (!Number.isFinite(cursor.x) || !Number.isFinite(cursor.y)) {
      this.dismiss();
      return;
    }

    const { tabRect, popupRect } = active.zone;

    if (pointInRect(cursor, tabRect)) return;
    if (popupRect) {
      if (pointInRect(cursor, popupRect)) return;
      const bridge = bridgeRect(tabRect, popupRect);

      if (bridge && pointInRect(cursor, bridge)) return;
    }

    this.dismiss();
  }

  private dismiss(): void {
    this.stop();
    this.onLeave();
  }
}

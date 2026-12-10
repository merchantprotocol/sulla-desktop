// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface TabHoverRect {
  x:      number;
  y:      number;
  width:  number;
  height: number;
}

export interface TabHoverCursorClock {
  setInterval(callback: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

/** Dismisses a visible tab-hover card when its source tab is no longer under the pointer. */
export class TabHoverCursorWatch {
  private timer: unknown;
  private polling = false;
  private active?: { rect: TabHoverRect; canRemainVisible: () => boolean };

  constructor(
    private readonly getCursor: () => { x: number; y: number },
    private readonly clock: TabHoverCursorClock,
    private readonly onLeave: () => void,
    private readonly intervalMs = 100,
  ) {}

  start(rect: TabHoverRect, canRemainVisible: () => boolean): void {
    this.stop();
    this.active = { rect, canRemainVisible };
    this.timer = this.clock.setInterval(() => this.check(), this.intervalMs);
    this.polling = true;
  }

  stop(): void {
    if (this.polling) this.clock.clearInterval(this.timer);
    this.timer = undefined;
    this.polling = false;
    this.active = undefined;
  }

  private check(): void {
    const active = this.active;

    if (!active) return;
    if (!active.canRemainVisible()) {
      this.dismiss();
      return;
    }

    const cursor = this.getCursor();
    const { x, y, width, height } = active.rect;
    // The rect is a half-open pixel box [x, x + width) x [y, y + height): main rounds it outward, so x + width is the first pixel outside.
    const outside = !Number.isFinite(cursor.x) || !Number.isFinite(cursor.y) ||
      cursor.x < x || cursor.x >= x + width ||
      cursor.y < y || cursor.y >= y + height;

    if (outside) this.dismiss();
  }

  private dismiss(): void {
    this.stop();
    this.onLeave();
  }
}

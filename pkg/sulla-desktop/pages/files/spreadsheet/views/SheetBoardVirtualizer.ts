// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface SheetBoardWindow {
  start:number;
  end:number;
  before:number;
  after:number;
}

/** Fixed-height card window keeps thousands of rows cheap to paint and scroll. */
export class SheetBoardVirtualizer {
  constructor(
    readonly rowHeight = 152,
    readonly overscan = 4,
  ) {}

  window(scrollTop:number, viewportHeight:number, rowCount:number):SheetBoardWindow {
    const firstVisible = Math.floor(Math.max(0, scrollTop) / this.rowHeight);
    const start = Math.max(0, firstVisible - this.overscan);
    const visibleCount = Math.ceil(Math.max(0, viewportHeight) / this.rowHeight) + this.overscan * 2;
    const end = Math.min(rowCount, start + visibleCount);
    return {
      start,
      end,
      before:start * this.rowHeight,
      after:Math.max(0, rowCount - end) * this.rowHeight,
    };
  }
}

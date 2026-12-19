// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface TabDragSlotRect {
  tabId: string;
  index: number;
  left:  number;
  width: number;
}

export interface TabDragReorderDecision {
  targetTabId:  string;
  beforeTarget: boolean;
  targetIndex:  number;
}

/**
 * Caches neighbour rects during pointer tab drag and resolves reorder slots using
 * dragged-tab-centre vs neighbour-midpoint (and leading-edge hysteresis when dragging
 * a wider tab over a narrower neighbour) so unequal-width tabs (e.g. 90px vs 360px)
 * never flip-flop.
 */
export class TabDragGeometry {
  private draggedId = '';
  private draggedWidth = 0;
  private neighbours: TabDragSlotRect[] = [];
  private frozenWidths = new Map<string, number>();
  private lastSwap?: { tabId: string; direction: 'left' | 'right' };

  start(
    draggedId: string,
    draggedWidth: number,
    neighbours: readonly TabDragSlotRect[],
    widthsToFreeze: ReadonlyMap<string, number>,
  ): void {
    this.draggedId = draggedId;
    this.draggedWidth = Math.max(1, draggedWidth);
    this.neighbours = neighbours
      .filter(slot => slot.tabId !== draggedId && slot.width > 0)
      .sort((left, right) => left.index - right.index);
    this.frozenWidths = new Map(widthsToFreeze);
    this.lastSwap = undefined;
  }

  refreshNeighbours(neighbours: readonly TabDragSlotRect[]): void {
    this.neighbours = neighbours
      .filter(slot => slot.tabId !== this.draggedId && slot.width > 0)
      .sort((left, right) => left.index - right.index);
    if (this.lastSwap && !this.neighbours.some(slot => slot.tabId === this.lastSwap!.tabId)) {
      this.lastSwap = undefined;
    }
  }

  get active(): boolean {
    return this.draggedId.length > 0;
  }

  get lockedWidths(): ReadonlyMap<string, number> | undefined {
    return this.frozenWidths.size > 0 ? this.frozenWidths : undefined;
  }

  get cachedNeighbours(): readonly TabDragSlotRect[] {
    return this.neighbours;
  }

  /**
   * Decide whether the dragged tab at `visualLeft` should swap with a neighbour.
   * Returns `null` when no swap should occur (maintaining stability across unequal widths
   * and enforcing a reverse-direction hysteresis dead band after a swap).
   */
  resolveSwap(visualLeft: number, currentIndex: number): TabDragReorderDecision | null {
    if (!this.active || this.neighbours.length === 0) return null;
    const draggedCenterX = visualLeft + this.draggedWidth / 2;
    const draggedLeft = visualLeft;
    const draggedRight = visualLeft + this.draggedWidth;

    // Check moving LEFT: scan neighbours currently before `currentIndex` from leftmost to rightmost.
    for (const neighbour of this.neighbours) {
      if (neighbour.index >= currentIndex) break;
      const midpoint = neighbour.left + neighbour.width / 2;
      const probe = this.draggedWidth < neighbour.width ? draggedCenterX : draggedLeft;
      const hysteresis = this.lastSwap?.tabId === neighbour.tabId && this.lastSwap.direction === 'right'
        ? Math.min(24, Math.min(this.draggedWidth, neighbour.width) * 0.4)
        : 0;

      if (probe < midpoint - hysteresis) {
        this.lastSwap = { tabId: neighbour.tabId, direction: 'left' };
        return {
          targetTabId:  neighbour.tabId,
          beforeTarget: true,
          targetIndex:  neighbour.index,
        };
      }
    }

    // Check moving RIGHT: scan neighbours currently after `currentIndex` from rightmost to leftmost.
    for (let i = this.neighbours.length - 1; i >= 0; i--) {
      const neighbour = this.neighbours[i];

      if (neighbour.index <= currentIndex) break;
      const midpoint = neighbour.left + neighbour.width / 2;
      const probe = this.draggedWidth < neighbour.width ? draggedCenterX : draggedRight;
      const hysteresis = this.lastSwap?.tabId === neighbour.tabId && this.lastSwap.direction === 'left'
        ? Math.min(24, Math.min(this.draggedWidth, neighbour.width) * 0.4)
        : 0;

      if (probe > midpoint + hysteresis) {
        this.lastSwap = { tabId: neighbour.tabId, direction: 'right' };
        return {
          targetTabId:  neighbour.tabId,
          beforeTarget: false,
          targetIndex:  neighbour.index,
        };
      }
    }

    return null;
  }

  reset(): void {
    this.draggedId = '';
    this.draggedWidth = 0;
    this.neighbours = [];
    this.frozenWidths.clear();
    this.lastSwap = undefined;
  }
}

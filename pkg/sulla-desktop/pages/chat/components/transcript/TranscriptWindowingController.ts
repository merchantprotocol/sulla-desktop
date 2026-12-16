// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface TranscriptWindow<T> {
  start: number;
  end: number;
  topSpacer: number;
  bottomSpacer: number;
  totalHeight: number;
}

export interface TranscriptVisibleAnchor {
  anchorMessageId: string;
  offset: number;
}

export interface TranscriptWindowingOptions<T> {
  idOf: (item: T) => string;
  anchorMessageIdOf: (item: T) => string | undefined;
  estimateHeightOf: (item: T) => number;
  spacingBeforeOf?: (item: T) => number;
  onChange: () => void;
  /** Called once each time an attached scroller first becomes measurable. */
  onScrollerReady?: (scroller: HTMLElement) => void;
  overscan?: number;
  gap?: number;
  resizeObserverFactory?: (callback: ResizeObserverCallback) => ResizeObserver;
}

/** Variable-height list window. Its only mounted elements are the measured window and overscan. */
export class TranscriptWindowingController<T> {
  private readonly estimates = new Map<string, number>();
  private readonly elements = new Map<string, Element>();
  private readonly idsByElement = new Map<Element, string>();
  private readonly resizeObserver?: ResizeObserver;
  private readonly overscan: number;
  private readonly gap: number;
  private items: readonly T[] = [];
  private offsets: number[] = [0];
  private indexById = new Map<string, number>();
  private indexByAnchorMessageId = new Map<string, number>();
  private visibleStart = 0;
  private visibleEnd = 0;
  private viewportStart = 0;
  private viewportHeight = 720;
  private observedScroller: HTMLElement | null = null;
  private scrollerListStart?: () => number;
  private scrollerHasRealHeight = false;

  constructor(private readonly options: TranscriptWindowingOptions<T>) {
    this.overscan = Math.max(0, options.overscan ?? 8);
    this.gap = Math.max(0, options.gap ?? 0);
    if (options.resizeObserverFactory) {
      this.resizeObserver = options.resizeObserverFactory(entries => this.measure(entries));
    }
  }

  get window(): TranscriptWindow<T> {
    const count = this.items.length;
    const start = Math.min(this.visibleStart, count);
    const end = Math.max(start, Math.min(this.visibleEnd, count));
    const totalHeight = this.totalHeight();
    return {
      start,
      end,
      topSpacer: start ? Math.max(0, this.offsetBeforeIndex(start) - this.boundarySpacing(start)) : 0,
      bottomSpacer: end < count ? Math.max(0, totalHeight - this.offsetBeforeIndex(end) + this.internalSpacingBefore(end)) : 0,
      totalHeight,
    };
  }

  get visibleItems(): readonly T[] {
    return this.items.slice(this.window.start, this.window.end);
  }

  setItems(items: readonly T[]): void {
    this.items = items;
    this.indexById = new Map();
    this.indexByAnchorMessageId = new Map();
    const activeIds = new Set<string>();
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      const id = this.options.idOf(item);
      activeIds.add(id);
      this.indexById.set(id, index);
      const anchorId = this.options.anchorMessageIdOf(item);
      if (anchorId && !this.indexByAnchorMessageId.has(anchorId)) this.indexByAnchorMessageId.set(anchorId, index);
    }
    for (const id of this.estimates.keys()) if (!activeIds.has(id)) this.estimates.delete(id);
    this.rebuildOffsets();
    this.updateRange();
    this.options.onChange();
  }

  /** Recalculate the visible indices from the scroll container's current position. */
  refreshViewport(scroller: HTMLElement, listStart: number): void {
    // First measurement of a new scroller starts observing its own size, so a
    // tab that mounts at 0px fills its window once the view gets real bounds.
    if (this.observedScroller !== scroller) {
      this.attachScroller(scroller, listStart);
      return;
    }
    const previousHeight = this.viewportHeight;
    if (this.updateViewport(scroller, listStart) || previousHeight !== this.viewportHeight) this.options.onChange();
    if (scroller === this.observedScroller) this.notifyScrollerReady(scroller);
  }

  /** Pin the virtual window to the newest rows without trusting a stale DOM position. */
  pinWindowToEnd(scroller: HTMLElement): void {
    const previousHeight = this.viewportHeight;
    const previousStart = this.visibleStart;
    const previousEnd = this.visibleEnd;
    this.viewportHeight = Math.max(1, scroller.clientHeight);
    this.viewportStart = Math.max(0, this.totalHeight() - this.viewportHeight);
    this.updateRange();
    if (previousHeight !== this.viewportHeight || previousStart !== this.visibleStart ||
      previousEnd !== this.visibleEnd) {
      this.options.onChange();
    }
  }

  /** Observe the scroller itself so a delayed WebContentsView size updates the window without scrolling. */
  attachScroller(scroller: HTMLElement, listStart: number | (() => number)): void {
    const getListStart = typeof listStart === 'function' ? listStart : () => listStart;
    if (this.observedScroller === scroller) {
      this.scrollerListStart = getListStart;
      this.refreshAttachedScroller();
      return;
    }
    this.detachScroller();
    this.observedScroller = scroller;
    this.scrollerListStart = getListStart;
    this.scrollerHasRealHeight = false;
    this.resizeObserver?.observe(scroller);
    this.refreshAttachedScroller();
  }

  /** Stop observing the scroller while this transcript is deactivated or unmounted. */
  detachScroller(scroller?: HTMLElement): void {
    const current = this.observedScroller;
    if (!current || (scroller && current !== scroller)) return;
    this.resizeObserver?.unobserve(current);
    this.observedScroller = null;
    this.scrollerListStart = undefined;
    this.scrollerHasRealHeight = false;
  }

  /** Keep an observed row attached to the variable-height measurement cache. */
  registerElement(id: string, value: unknown): void {
    const element = TranscriptWindowingController.elementOf(value);
    const current = this.elements.get(id);
    if (current === element) return;
    if (current) {
      this.resizeObserver?.unobserve(current);
      this.idsByElement.delete(current);
      this.elements.delete(id);
    }
    if (!element) return;
    this.elements.set(id, element);
    this.idsByElement.set(element, id);
    this.resizeObserver?.observe(element);
  }

  indexOf(id: string): number | undefined { return this.indexById.get(id); }

  indexOfAnchorMessage(messageId: string): number | undefined {
    return this.indexByAnchorMessageId.get(messageId);
  }

  captureAnchor(scroller: HTMLElement): TranscriptVisibleAnchor | undefined {
    const viewport = scroller.getBoundingClientRect();
    let best: { index: number; messageId: string; offset: number } | undefined;
    for (const [id, element] of this.elements) {
      const index = this.indexById.get(id);
      const item = index === undefined ? undefined : this.items[index];
      const messageId = item ? this.options.anchorMessageIdOf(item) : undefined;
      if (index === undefined || !messageId) continue;
      const bounds = element.getBoundingClientRect();
      if (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) continue;
      if (!best || index < best.index) best = { index, messageId, offset: bounds.top - viewport.top };
    }
    return best ? { anchorMessageId: best.messageId, offset: best.offset } : undefined;
  }

  /** Content-coordinate offset of a row from the start of the virtual list. */
  offsetBeforeIndex(index: number): number {
    const bounded = Math.max(0, Math.min(index, this.items.length));
    return this.offsets[bounded] ?? 0;
  }

  /** Restore an anchor at the same viewport offset after prepends, resizes, or remounts. */
  restoreAnchor(scroller: HTMLElement, listStart: number, messageId: string, offset: number): boolean {
    const index = this.indexOfAnchorMessage(messageId);
    if (index === undefined) return false;
    scroller.scrollTo({ top: Math.max(0, listStart + this.offsetBeforeIndex(index) - offset), behavior: 'instant' as ScrollBehavior });
    this.refreshViewport(scroller, listStart);
    return true;
  }

  /** Scroll a row toward the center so its ref is mounted before a transcript jump. */
  scrollIndexIntoView(scroller: HTMLElement, listStart: number, index: number): boolean {
    if (index < 0 || index >= this.items.length) return false;
    const rowHeight = this.rowHeight(index);
    scroller.scrollTo({
      top: Math.max(0, listStart + this.offsetBeforeIndex(index) - (scroller.clientHeight - rowHeight) / 2),
      behavior: 'instant' as ScrollBehavior,
    });
    this.refreshViewport(scroller, listStart);
    return true;
  }

  reset(): void {
    this.items = [];
    this.estimates.clear();
    this.indexById.clear();
    this.indexByAnchorMessageId.clear();
    this.offsets = [0];
    this.visibleStart = 0;
    this.visibleEnd = 0;
    this.viewportStart = 0;
    this.rebuildOffsets();
    this.options.onChange();
  }

  dispose(): void {
    this.detachScroller();
    this.resizeObserver?.disconnect();
    this.elements.clear();
    this.idsByElement.clear();
    this.estimates.clear();
    this.items = [];
  }

  private measure(entries: ResizeObserverEntry[]): void {
    let changed = false;
    let scrollerChanged = false;
    let readyScroller: HTMLElement | null = null;
    for (const entry of entries) {
      if (entry.target === this.observedScroller) {
        const scroller = this.observedScroller;
        if (scroller) {
          const previousHeight = this.viewportHeight;
          const previousStart = this.visibleStart;
          const previousEnd = this.visibleEnd;
          this.updateViewport(scroller, this.scrollerListStart?.() ?? 0);
          scrollerChanged ||= previousHeight !== this.viewportHeight ||
            previousStart !== this.visibleStart || previousEnd !== this.visibleEnd;
          readyScroller = scroller;
        }
        continue;
      }
      const id = this.idsByElement.get(entry.target);
      if (!id) continue;
      const height = this.measuredHeight(entry.target);
      if (height <= 0) continue;
      const previous = this.estimates.get(id);
      if (previous !== undefined && Math.abs(previous - height) < 0.5) continue;
      this.estimates.set(id, height);
      changed = true;
    }
    if (changed) {
      this.rebuildOffsets();
      this.updateRange();
    }
    if (changed || scrollerChanged) this.options.onChange();
    // Publish the resized window before letting the transcript follow the
    // bottom. Its ready callback waits for Vue's next tick before it pins the
    // virtual window to the newest rows, independent of stale mounted geometry.
    if (readyScroller) this.notifyScrollerReady(readyScroller);
  }

  private refreshAttachedScroller(): void {
    const scroller = this.observedScroller;
    if (!scroller) return;
    const previousHeight = this.viewportHeight;
    const previousStart = this.visibleStart;
    const previousEnd = this.visibleEnd;
    this.updateViewport(scroller, this.scrollerListStart?.() ?? 0);
    if (previousHeight !== this.viewportHeight || previousStart !== this.visibleStart || previousEnd !== this.visibleEnd) {
      this.options.onChange();
    }
    this.notifyScrollerReady(scroller);
  }

  private updateViewport(scroller: HTMLElement, listStart: number): boolean {
    const previousStart = this.visibleStart;
    const previousEnd = this.visibleEnd;
    this.viewportStart = Math.max(0, scroller.scrollTop - listStart);
    this.viewportHeight = Math.max(1, scroller.clientHeight);
    this.updateRange();
    return previousStart !== this.visibleStart || previousEnd !== this.visibleEnd;
  }

  private notifyScrollerReady(scroller: HTMLElement): void {
    if (scroller.clientHeight <= 0 || this.scrollerHasRealHeight) return;
    this.scrollerHasRealHeight = true;
    this.options.onScrollerReady?.(scroller);
  }

  private measuredHeight(element: Element): number {
    const rect = element.getBoundingClientRect();
    const style = element.ownerDocument.defaultView?.getComputedStyle(element);
    const marginTop = Number.parseFloat(style?.marginTop ?? '0') || 0;
    const marginBottom = Number.parseFloat(style?.marginBottom ?? '0') || 0;
    return Math.max(0, rect.height + marginTop + marginBottom);
  }

  private rowHeight(index: number): number {
    if (index < 0 || index >= this.items.length) return 0;
    const item = this.items[index]!;
    // Zero and other falsy values are valid rows; bounds checks detect absence.
    const id = this.options.idOf(item);
    return this.estimates.get(id) ?? Math.max(1, this.options.estimateHeightOf(item));
  }

  private rebuildOffsets(): void {
    const offsets = new Array<number>(this.items.length + 1);
    let offset = 0;
    for (let index = 0; index < this.items.length; index++) {
      offset += this.internalSpacingBefore(index);
      if (index > 0) offset += this.gap;
      offsets[index] = offset;
      offset += this.rowHeight(index);
    }
    offsets[this.items.length] = offset;
    this.offsets = offsets;
  }

  private totalHeight(): number {
    return this.offsets[this.items.length] ?? 0;
  }

  private updateRange(): void {
    const count = this.items.length;
    if (!count) { this.visibleStart = 0; this.visibleEnd = 0; return; }
    const first = this.indexAt(this.viewportStart);
    const last = this.indexAt(this.viewportStart + this.viewportHeight);
    this.visibleStart = Math.max(0, first - this.overscan);
    this.visibleEnd = Math.min(count, last + this.overscan + 1);
  }

  private indexAt(offset: number): number {
    const count = this.items.length;
    if (!count) return 0;
    const target = Math.max(0, Math.min(offset, this.totalHeight()));
    let low = 0;
    let high = count;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const rowEnd = (this.offsets[middle] ?? 0) + this.rowHeight(middle);
      if (rowEnd <= target) low = middle + 1;
      else high = middle;
    }
    return Math.min(count - 1, low);
  }

  private internalSpacingBefore(index: number): number {
    const item = this.items[index];
    if (!item) return 0;
    return Math.max(0, this.options.spacingBeforeOf?.(item) ?? 0);
  }

  private boundarySpacing(index: number): number {
    return this.internalSpacingBefore(index) + (index > 0 ? this.gap : 0);
  }

  private static elementOf(value: unknown): Element | null {
    if (typeof Element !== 'undefined' && value instanceof Element) return value;
    if (!value || typeof value !== 'object' || !('$el' in value)) return null;
    const root = (value as { $el?: unknown }).$el;
    if (typeof Element !== 'undefined' && root instanceof Element) return root;
    if (typeof Node !== 'undefined' && root instanceof Node) {
      let node: Node | null = root;
      while (node && node.nodeType !== 1) node = node.nextSibling;
      return node as Element | null;
    }
    return null;
  }
}

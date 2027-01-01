// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

type HideTimer = ReturnType<typeof setTimeout>;
type ScheduleHide = (callback: () => void, delayMs: number) => HideTimer;
type CancelHide = (timer: HideTimer) => void;

/** Keeps the block handle alive while the pointer crosses the editor gutter. */
export class RichBlockHandleHoverController {
  private hideTimer: HideTimer | undefined;
  private activeBlockTop: number | null = null;
  private pointerOverHandle = false;
  private touchPinned = false;
  private menuOpen = false;
  private attachedDocument: Document | undefined;
  private outsidePointerDown: ((event: PointerEvent) => void) | undefined;

  constructor(
    private readonly onBlockTopChange: (top: number | null) => void,
    private readonly scheduleHide: ScheduleHide = (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
    private readonly cancelHideTimer: CancelHide = timer => globalThis.clearTimeout(timer),
    private readonly hideDelayMs = 300,
  ) {}

  get blockTop(): number | null {
    return this.activeBlockTop;
  }

  attachDocument(document: Document, getCanvas: () => HTMLElement | undefined): void {
    this.detachDocument();
    this.attachedDocument = document;
    this.outsidePointerDown = event => {
      if (event.pointerType !== 'touch' || this.targetIsInside(event.target, getCanvas())) return;
      this.touchPinned = false;
      this.pointerOverHandle = false;
      this.requestHide();
    };
    document.addEventListener('pointerdown', this.outsidePointerDown, true);
  }

  pointerMoved(event: PointerEvent, canvas: HTMLElement | undefined, editor: HTMLElement | undefined): void {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest('.rich-block-handle')) {
      this.pointerEnteredHandle();
      return;
    }
    if (target.closest('.rich-block-menu')) {
      this.cancelPendingHide();
      return;
    }
    if (target.closest('.rich-selection-toolbar,.rich-link-popover')) return;

    const block = this.blockFromTarget(target, editor);
    if (!block || !canvas || this.menuOpen) {
      this.requestHide();
      return;
    }
    this.activateBlock(block.getBoundingClientRect().top - canvas.getBoundingClientRect().top);
  }

  pointerDown(event: PointerEvent, canvas: HTMLElement | undefined, editor: HTMLElement | undefined): void {
    if (event.pointerType !== 'touch') return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest('.rich-block-menu')) {
      this.cancelPendingHide();
      return;
    }
    if (target.closest('.rich-block-handle')) {
      this.pointerEnteredHandle();
      return;
    }
    this.pointerOverHandle = false;

    const block = this.blockFromTarget(target, editor);
    if (!block || !canvas) {
      this.touchPinned = false;
      this.requestHide();
      return;
    }
    this.touchPinned = true;
    this.activateBlock(block.getBoundingClientRect().top - canvas.getBoundingClientRect().top);
  }

  pointerLeftCanvas(event: PointerEvent, canvas: HTMLElement | undefined): void {
    if (this.targetIsInside(event.relatedTarget, canvas)) return;
    this.requestHide();
  }

  pointerEnteredHandle(): void {
    this.pointerOverHandle = true;
    this.cancelPendingHide();
    if (this.activeBlockTop !== null) this.onBlockTopChange(this.activeBlockTop);
  }

  pointerLeftHandle(): void {
    this.pointerOverHandle = false;
    this.requestHide();
  }

  setMenuOpen(open: boolean, anchorTop?: number | null): void {
    this.menuOpen = open;
    if (open) {
      if (anchorTop !== undefined && anchorTop !== null) this.activeBlockTop = anchorTop;
      if (this.activeBlockTop !== null) this.onBlockTopChange(this.activeBlockTop);
      this.cancelPendingHide();
      return;
    }
    this.requestHide();
  }

  clear(): void {
    this.cancelPendingHide();
    this.activeBlockTop = null;
    this.pointerOverHandle = false;
    this.touchPinned = false;
    this.menuOpen = false;
    this.onBlockTopChange(null);
  }

  dispose(): void {
    this.clear();
    this.detachDocument();
  }

  private activateBlock(top: number): void {
    if (this.menuOpen) return;
    this.activeBlockTop = top;
    this.onBlockTopChange(top);
    this.cancelPendingHide();
  }

  private blockFromTarget(target: Element, editor: HTMLElement | undefined): Element | null {
    if (!editor) return null;
    const block = target.closest('p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,th,td,.rich-table-wrap,.rich-opaque-chip');
    return block && editor.contains(block) ? block : null;
  }

  private requestHide(): void {
    if (this.menuOpen || this.pointerOverHandle || this.touchPinned) {
      this.cancelPendingHide();
      return;
    }
    this.cancelPendingHide();
    this.hideTimer = this.scheduleHide(() => {
      this.hideTimer = undefined;
      if (this.menuOpen || this.pointerOverHandle || this.touchPinned) return;
      this.activeBlockTop = null;
      this.onBlockTopChange(null);
    }, this.hideDelayMs);
  }

  private cancelPendingHide(): void {
    if (this.hideTimer === undefined) return;
    this.cancelHideTimer(this.hideTimer);
    this.hideTimer = undefined;
  }

  private targetIsInside(target: EventTarget | null, container: HTMLElement | undefined): boolean {
    return target instanceof Node && Boolean(container?.contains(target));
  }

  private detachDocument(): void {
    if (this.attachedDocument && this.outsidePointerDown) {
      this.attachedDocument.removeEventListener('pointerdown', this.outsidePointerDown, true);
    }
    this.attachedDocument = undefined;
    this.outsidePointerDown = undefined;
  }
}

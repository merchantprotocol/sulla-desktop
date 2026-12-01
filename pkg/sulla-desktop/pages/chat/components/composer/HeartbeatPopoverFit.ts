// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// The heartbeat popover opens leftwards from the heart's right edge. This
// measures how much room there is between that edge and the left edge of
// the nearest clipping ancestor (the chat pane), so the popover never runs
// past either side of the pane.
export class HeartbeatPopoverFit {
  constructor(
    private readonly viewport: Window & typeof globalThis,
    private readonly preferredWidth = 360,
    private readonly gutter = 16,
  ) {}

  maxWidth(anchor: HTMLElement): number {
    const right = anchor.getBoundingClientRect().right;
    const clip = this.clippingAncestor(anchor);
    const left = clip ? clip.getBoundingClientRect().left : 0;

    return Math.max(0, Math.min(this.preferredWidth, right - Math.max(left, 0) - this.gutter));
  }

  observeResizes(anchor: HTMLElement, onResize: () => void): () => void {
    const ResizeObserverConstructor = this.viewport.ResizeObserver;
    const observer = ResizeObserverConstructor ? new ResizeObserverConstructor(() => onResize()) : null;
    const clippingAncestor = this.clippingAncestor(anchor);

    observer?.observe(anchor);
    if (clippingAncestor) observer?.observe(clippingAncestor);
    this.viewport.addEventListener('resize', onResize);

    let active = true;

    return () => {
      if (!active) return;
      active = false;
      observer?.disconnect();
      this.viewport.removeEventListener('resize', onResize);
    };
  }

  private clippingAncestor(element: HTMLElement): HTMLElement | null {
    for (let node = element.parentElement; node; node = node.parentElement) {
      const style = this.viewport.getComputedStyle(node);

      if ([style.overflow, style.overflowX].some(value => value && value !== 'visible')) return node;
    }
    return null;
  }
}

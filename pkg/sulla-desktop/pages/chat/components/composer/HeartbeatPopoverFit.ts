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
    private readonly viewport: Window,
    private readonly preferredWidth = 360,
    private readonly gutter = 16,
  ) {}

  maxWidth(anchor: HTMLElement): number {
    const right = anchor.getBoundingClientRect().right;
    const clip = this.clippingAncestor(anchor);
    const left = clip ? clip.getBoundingClientRect().left : 0;

    return Math.max(0, Math.min(this.preferredWidth, right - Math.max(left, 0) - this.gutter));
  }

  private clippingAncestor(element: HTMLElement): HTMLElement | null {
    for (let node = element.parentElement; node; node = node.parentElement) {
      const style = this.viewport.getComputedStyle(node);

      if ([style.overflow, style.overflowX].some(value => value && value !== 'visible')) return node;
    }
    return null;
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Converts a chat's stored split ratio to pixels and back.
 *
 * In the approved mockup the app's left rail sits inside the split row, so the
 * chat share is a percentage of the row *including* the rail. The pane is
 * mounted to the right of the rail, so its own width excludes it; the
 * component's left offset in the window (the "lead", capped to rail size so a
 * wider sidebar never inflates the chat) is added back before applying the
 * ratio. Dragging uses the same formula, so the divider never jumps under the
 * pointer.
 */
export class ChatPaneSplitGeometry {
  /** Largest left offset treated as the app rail (the mockup's rail is 48px). */
  static readonly MAX_LEAD_PX = 64;

  /** The rail-sized offset to add back, from the pane container's left edge in the window. */
  lead(containerLeft: number): number {
    if (!Number.isFinite(containerLeft) || containerLeft <= 0) return 0;
    return Math.min(ChatPaneSplitGeometry.MAX_LEAD_PX, Math.round(containerLeft));
  }

  /** Chat column width in px for `ratio` (percent). */
  chatWidth(ratio: number, containerWidth: number, lead: number): number {
    return (ratio / 100) * (containerWidth + lead);
  }

  /** The ratio (percent, unclamped) that puts the divider at `pointerX`. */
  ratioAt(pointerX: number, containerLeft: number, containerWidth: number): number {
    const row = containerWidth + this.lead(containerLeft);
    if (row <= 0) return Number.NaN;
    return ((pointerX - containerLeft) * 100) / row;
  }

  /** CSS flex-basis for the chat column (percentages resolve against the pane container). */
  cssBasis(ratio: number, lead: number): string {
    return `calc((100% + ${ lead }px) * ${ ratio / 100 })`;
  }
}

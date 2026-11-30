// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** PDF zoom for the pane: 10-point steps, clamped to 50–160% (mockup revision 2). */
export class ChatPaneZoom {
  static readonly MIN = 50;
  static readonly MAX = 160;
  static readonly STEP = 10;

  constructor(private current = 100) {}

  get value(): number { return this.current }
  get canZoomIn(): boolean { return this.current < ChatPaneZoom.MAX }
  get canZoomOut(): boolean { return this.current > ChatPaneZoom.MIN }

  zoomIn(): number { return this.set(this.current + ChatPaneZoom.STEP) }
  zoomOut(): number { return this.set(this.current - ChatPaneZoom.STEP) }
  reset(): number { return this.set(100) }

  private set(value: number): number {
    this.current = Math.min(ChatPaneZoom.MAX, Math.max(ChatPaneZoom.MIN, value));
    return this.current;
  }
}

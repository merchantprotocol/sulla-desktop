// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Computed renderer styles needed to preserve the existing rail tooltip in a native overlay. */
export interface ModeRailTooltipStyle {
  color: string;
  backgroundColor: string;
  borderColor: string;
  borderRadius: string;
  boxShadow: string;
  font: string;
  letterSpacing: string;
  padding: string;
  transition: string;
  transitionDelay: string;
}

/** Coordinates are CSS pixels in the owning renderer's content area. */
export interface ModeRailTooltipRequest {
  requestId: string;
  text: string;
  anchor: { x: number; centerY: number };
  width: number;
  height: number;
  style: ModeRailTooltipStyle;
}

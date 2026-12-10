// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface DesktopCaptureMandatoryConstraints {
  chromeMediaSource: 'desktop';
  chromeMediaSourceId: string;
  maxWidth: number;
  maxHeight: number;
  maxFrameRate: number;
}

/** Provides a generous Chromium cap so screen and window sources can retain native pixels. */
export class ScreenCaptureConstraints {
  constructor(
    private readonly maxWidth = 7680,
    private readonly maxHeight = 4320,
    private readonly maxFrameRate = 30,
  ) {}

  forSource(sourceId: string): DesktopCaptureMandatoryConstraints {
    return {
      chromeMediaSource: 'desktop',
      chromeMediaSourceId: sourceId,
      maxWidth: this.maxWidth,
      maxHeight: this.maxHeight,
      maxFrameRate: this.maxFrameRate,
    };
  }
}

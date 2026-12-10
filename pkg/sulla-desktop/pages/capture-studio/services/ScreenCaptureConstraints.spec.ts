// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { ScreenCaptureConstraints } from './ScreenCaptureConstraints';

describe('ScreenCaptureConstraints', () => {
  // Story: Jonathon can capture a native-resolution display without Chromium silently capping it at 720p
  // Asked: 2026-12-10 · Source: CAPTURE-QUALITY-BRIEF.md A9
  // Catches: desktop constraints omitting maximum dimensions or setting them below common native display sizes
  it('requests the chosen desktop source with native-size maximum dimensions', () => {
    const constraints = new ScreenCaptureConstraints().forSource('screen:2:0');

    expect(constraints.chromeMediaSource).toBe('desktop');
    expect(constraints.chromeMediaSourceId).toBe('screen:2:0');
    expect(constraints.maxWidth).toBeGreaterThanOrEqual(3840);
    expect(constraints.maxHeight).toBeGreaterThanOrEqual(2160);
  });
});

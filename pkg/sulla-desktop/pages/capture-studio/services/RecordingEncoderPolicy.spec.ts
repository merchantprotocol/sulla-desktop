// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { RecordingEncoderPolicy } from './RecordingEncoderPolicy';

function track(width: number, height: number, frameRate = 30) {
  return { getSettings: () => ({ width, height, frameRate }) };
}

describe('RecordingEncoderPolicy', () => {
  // Story: Jonathon can record a 1080p camera at a useful bitrate that scales with source quality so saved video stays full quality
  // Asked: 2026-12-10 · Source: CAPTURE-QUALITY-BRIEF.md A8
  // Catches: 1080p being encoded below 10 Mbps, larger sources receiving less bitrate, or runaway frame-rate scaling
  it('keeps 1080p camera above 10 Mbps and scales boundedly with pixels and frame rate', () => {
    const policy = new RecordingEncoderPolicy(() => true);
    const hd = policy.select(track(1920, 1080), 'camera');
    const fourK = policy.select(track(3840, 2160), 'camera');
    const fourKFast = policy.select(track(3840, 2160, 120), 'camera');

    expect(hd.videoBitsPerSecond).toBeGreaterThanOrEqual(10_000_000);
    expect(fourK.videoBitsPerSecond).toBeGreaterThan(hd.videoBitsPerSecond);
    expect(fourKFast.videoBitsPerSecond).toBeGreaterThan(fourK.videoBitsPerSecond);
    expect(fourKFast.frameRate).toBe(60);
  });

  // Story: Jonathon gets broadly playable high-quality recordings with a safe fallback when a preferred encoder is unavailable
  // Asked: 2026-12-10 · Source: CAPTURE-QUALITY-BRIEF.md A8
  // Catches: choosing WebM before supported MP4, using H.264 beyond its frame limit, or retrying the failed codec
  it('prefers MP4 codecs in order, skips oversized H.264, and advances after failure', () => {
    const policy = new RecordingEncoderPolicy(() => true);
    const ordinary = policy.select(track(1920, 1080), 'camera');
    expect(ordinary.mimeType).toContain('avc1.640033');
    expect(ordinary.container).toBe('mp4');

    expect(policy.fallbackAfter(ordinary.mimeType, ordinary.width, ordinary.height, false)).toEqual({
      mimeType: 'video/mp4;codecs=avc1', container: 'mp4',
    });

    const oversized = policy.select(track(5000, 3000), 'screen');
    expect(oversized.mimeType).toContain('hvc1');
    expect(oversized.mimeType).not.toContain('avc1');
  });
});

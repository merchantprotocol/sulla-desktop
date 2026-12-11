// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { CameraQualityResolver } from './CameraQualityResolver';

function cameraTrack(options: {
  maxWidth?: number; maxHeight?: number; maxFrameRate?: number;
  width?: number; height?: number; reject?: boolean;
}) {
  let width = options.width ?? 1920;
  let height = options.height ?? 1080;
  const applyConstraints = vi.fn(async(constraints: MediaTrackConstraints) => {
    if (options.reject) throw new DOMException('unsupported', 'OverconstrainedError');
    if (typeof constraints.width === 'number') width = constraints.width;
    if (typeof constraints.height === 'number') height = constraints.height;
  });
  return {
    applyConstraints,
    getCapabilities: () => ({
      width: { min: 320, max: options.maxWidth ?? 3840 },
      height: { min: 240, max: options.maxHeight ?? 2160 },
      frameRate: { min: 1, max: options.maxFrameRate ?? 60 },
    }),
    getSettings: () => ({ width, height, frameRate: 30 }),
  } as unknown as MediaStreamTrack;
}

describe('CameraQualityResolver', () => {
  // Story: Jonathon can choose Highest and receive the camera's maximum resolution, prioritizing pixels over frame rate
  // Asked: 2026-12-10 · Source: CAPTURE-QUALITY-BRIEF.md A3
  // Catches: Highest retaining the already-open lower resolution instead of applying device capability maxima
  it('applies the camera capability maxima for Highest', async() => {
    const resolver = new CameraQualityResolver();
    const track = cameraTrack({ maxWidth: 4096, maxHeight: 2160, maxFrameRate: 60 });

    await expect(resolver.applyPreset(track, 'highest')).resolves.toBe(true);
    expect(track.getSettings()).toEqual(expect.objectContaining({ width: 4096, height: 2160 }));
  });

  // Story: Jonathon can request unsupported camera quality without losing the working camera feed
  // Asked: 2026-12-10 · Source: CAPTURE-QUALITY-BRIEF.md A10
  // Catches: an optional Highest upgrade throwing and blanking the source tile
  it('keeps the current camera usable when Highest constraints are unsupported', async() => {
    const resolver = new CameraQualityResolver();
    const track = cameraTrack({ width: 1920, height: 1080, reject: true });

    await expect(resolver.applyPreset(track, 'highest')).resolves.toBe(true);
    expect(track.getSettings()).toEqual(expect.objectContaining({ width: 1920, height: 1080 }));
  });
});

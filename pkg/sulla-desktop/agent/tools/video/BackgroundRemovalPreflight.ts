// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MediaProbe } from './ProbeService';

/** Estimates segmentation work at a conservative 3 frames per second for 1080p input. */
export class BackgroundRemovalPreflight {
  private readonly deadlineMs = 30 * 60_000;
  private readonly safeDeadlineFraction = 0.9;
  private readonly framesPerSecondAt1080p = 3;

  assertFits(probe: MediaProbe): void {
    const stream = probe.streams.find(item => item.type === 'video');
    const duration = Number(probe.duration);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('Could not determine input video duration for background-removal preflight.');
    const rawFrameRate = Number(stream?.frameRate);
    const rawWidth = Number(stream?.width);
    const rawHeight = Number(stream?.height);
    const frameRate = Number.isFinite(rawFrameRate) && rawFrameRate > 0 ? rawFrameRate : 30;
    const width = Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : 1920;
    const height = Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : 1080;
    const pixelScale = Math.max(1, width * height / (1920 * 1080));
    const estimatedSeconds = duration * frameRate / this.framesPerSecondAt1080p * pixelScale;
    const safeSeconds = this.deadlineMs * this.safeDeadlineFraction / 1000;
    if (estimatedSeconds <= safeSeconds) return;

    const estimateMinutes = Math.ceil(estimatedSeconds / 60);
    const safeMinutes = Math.round(safeSeconds / 60);
    throw new Error(
      `Background removal is estimated to take about ${ estimateMinutes } minutes at ~3 frames/second for 1080p `
      + `(${ width }x${ height } input), exceeding its ${ safeMinutes }-minute safety limit within a 30-minute tool deadline. `
      + `Trim the video into shorter parts with sulla video/trim, process each part, then join them with sulla video/concat.`,
    );
  }
}

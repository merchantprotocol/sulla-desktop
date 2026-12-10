// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { QualityConfig, QualityPreset } from '../composables/useMediaSources';

type QualityLogger = Pick<Console, 'info'>;

/** Negotiates camera requests without turning unsupported quality into a capture failure. */
export class CameraQualityResolver {
  constructor(private readonly logger: QualityLogger = console) {}

  idealConstraints(config: QualityConfig): MediaTrackConstraints {
    return {
      width:     { ideal: config.width },
      height:    { ideal: config.height },
      frameRate: { ideal: config.frameRate },
    };
  }

  async applyPreset(track: MediaStreamTrack, preset: QualityPreset, config?: QualityConfig): Promise<boolean> {
    if (preset === 'auto') {
      try {
        await track.applyConstraints({ width: {}, height: {}, frameRate: {} });
        return true;
      } catch {
        return false;
      }
    }

    if (preset === 'highest') return this.applyHighest(track);
    if (!config) return false;

    try {
      await track.applyConstraints(this.idealConstraints(config));
    } catch {
      return false;
    }
    // Chromium only scales an open camera down; a larger request needs a fresh open (false → caller re-acquires).
    return !this.canGrowTo(track, config.width * config.height);
  }

  /** True when the device could deliver more pixels (up to `requestedPixels`) than the open track does. */
  private canGrowTo(track: MediaStreamTrack, requestedPixels: number): boolean {
    try {
      const capabilities = track.getCapabilities();
      const maxPixels = (capabilities.width?.max ?? 0) * (capabilities.height?.max ?? 0);
      return this.pixels(track) < Math.min(requestedPixels, maxPixels);
    } catch {
      return false;
    }
  }

  logIfBelowRequest(track: MediaStreamTrack, preset: QualityPreset, config?: QualityConfig): void {
    if (preset === 'auto') return;

    let settings: MediaTrackSettings;
    let requestedWidth = config?.width ?? 0;
    let requestedHeight = config?.height ?? 0;
    let requestedFrameRate = config?.frameRate ?? 0;

    try {
      settings = track.getSettings();
      if (preset === 'highest') {
        const capabilities = track.getCapabilities();
        requestedWidth = capabilities.width?.max ?? requestedWidth;
        requestedHeight = capabilities.height?.max ?? requestedHeight;
        requestedFrameRate = Math.min(capabilities.frameRate?.max ?? 30, 60);
      }
    } catch {
      return;
    }

    const belowRequest = (settings.width ?? 0) < requestedWidth
      || (settings.height ?? 0) < requestedHeight
      || (settings.frameRate ?? 0) < requestedFrameRate;
    if (!belowRequest) return;

    const requested = `${ requestedWidth }×${ requestedHeight }@${ requestedFrameRate }`;
    const delivered = `${ settings.width ?? 'unknown' }×${ settings.height ?? 'unknown' }@${ settings.frameRate ?? 'unknown' }`;
    this.logger.info(`[CameraQualityResolver] Camera delivered ${ delivered } for requested ${ requested } (${ preset }); keeping the camera's best available quality.`);
  }

  private pixels(track: MediaStreamTrack): number {
    try {
      const settings = track.getSettings();
      return (settings.width ?? 0) * (settings.height ?? 0);
    } catch {
      return 0;
    }
  }

  private async applyHighest(track: MediaStreamTrack): Promise<boolean> {
    let width: number;
    let height: number;
    let frameRate: number;

    try {
      const capabilities = track.getCapabilities();
      width = capabilities.width?.max ?? 0;
      height = capabilities.height?.max ?? 0;
      frameRate = Math.min(capabilities.frameRate?.max ?? 30, 60);
    } catch {
      return true;
    }

    if (width <= 0 || height <= 0) return true;

    // No aspectRatio hint: width.max and height.max can come from different modes (e.g. a 4:3 photo mode).
    const sizeConstraints: MediaTrackConstraints = { width, height };

    // Resolution first: never trade pixels for frame rate.
    try {
      await track.applyConstraints({ ...sizeConstraints, frameRate: 30 });
    } catch {
      // Keep the already-open stream. A failed optional quality upgrade must not blank the tile.
      return true;
    }
    if (this.pixels(track) < width * height) return false;
    if (frameRate <= 30) return true;
    const sizedPixels = this.pixels(track);
    try {
      await track.applyConstraints({ ...sizeConstraints, frameRate });
      if (this.pixels(track) < sizedPixels) await track.applyConstraints({ ...sizeConstraints, frameRate: 30 });
    } catch {
      try { await track.applyConstraints({ ...sizeConstraints, frameRate: 30 }); } catch { /* keep current stream */ }
    }

    return true;
  }
}

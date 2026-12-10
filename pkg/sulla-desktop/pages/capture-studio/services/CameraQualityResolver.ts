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
      return true;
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

    const sizeConstraints: MediaTrackConstraints = {
      width,
      height,
      aspectRatio: { ideal: width / height },
    };

    try {
      await track.applyConstraints({ ...sizeConstraints, frameRate });
    } catch {
      // Some devices expose independent maxima that are only available at 30fps.
      try {
        await track.applyConstraints({ ...sizeConstraints, frameRate: 30 });
      } catch {
        // Keep the already-open stream. A failed optional quality upgrade must not blank the tile.
      }
    }

    return true;
  }
}

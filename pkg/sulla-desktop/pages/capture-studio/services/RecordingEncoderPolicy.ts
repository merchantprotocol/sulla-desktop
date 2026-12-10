// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { QualityPreset } from '../composables/useMediaSources';

export type RecordingVideoSourceType = 'camera' | 'screen';

export interface RecordingEncoderSelection {
  mimeType: string;
  videoBitsPerSecond: number;
  width: number;
  height: number;
  frameRate: number;
}

interface RecordingTrackSettingsProvider {
  getSettings?: () => MediaTrackSettings;
}

/** Selects a supported WebM encoder and bitrate from the source track's real capture dimensions. */
export class RecordingEncoderPolicy {
  private readonly presetFallbacks: Readonly<Record<QualityPreset, { width: number; height: number; frameRate: number }>> = Object.freeze({
    '480p':  { width: 854, height: 480, frameRate: 30 },
    '720p':  { width: 1280, height: 720, frameRate: 30 },
    '1080p': { width: 1920, height: 1080, frameRate: 30 },
    '4k':    { width: 3840, height: 2160, frameRate: 30 },
    // Auto normally reports its native settings; 1080p is the safe fallback
    // for browsers/tracks that omit settings entirely.
    auto:    { width: 1920, height: 1080, frameRate: 30 },
  });
  private readonly codecPreference = Object.freeze(['avc1', 'h264', 'vp9', 'vp8'] as const);

  constructor(
    private readonly supportsMimeType: (mimeType: string) => boolean = mimeType =>
      typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mimeType),
  ) {}

  select(
    track: RecordingTrackSettingsProvider,
    sourceType: RecordingVideoSourceType,
    quality: QualityPreset = 'auto',
    includesAudio = false,
  ): RecordingEncoderSelection {
    const settings = track.getSettings?.() ?? {};
    const fallback = this.presetFallbacks[quality] ?? this.presetFallbacks.auto;
    const width = this.resolveSetting(settings.width, fallback.width);
    const height = this.resolveSetting(settings.height, fallback.height);
    const frameRate = this.resolveSetting(settings.frameRate, fallback.frameRate);
    const bitsPerPixel = sourceType === 'camera' ? 0.25 : 0.12;
    const minimumBitrate = width * height >= 1920 * 1080 ? 10_000_000 : 8_000_000;
    const videoBitsPerSecond = Math.round(Math.min(80_000_000, Math.max(minimumBitrate, width * height * frameRate * bitsPerPixel)));

    return {
      mimeType: this.selectMimeType(includesAudio),
      videoBitsPerSecond,
      width,
      height,
      frameRate,
    };
  }

  private resolveSetting(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
  }

  private selectMimeType(includesAudio: boolean): string {
    const preferredCodecs = includesAudio
      ? ['avc1,opus', 'h264,opus', 'avc1', 'h264', 'vp9,opus', 'vp9', 'vp8,opus', 'vp8']
      : this.codecPreference;

    for (const codecs of preferredCodecs) {
      const mimeType = `video/webm;codecs=${ codecs }`;
      try {
        if (this.supportsMimeType(mimeType)) return mimeType;
      } catch {
        // Probe the next codec if the browser rejects a MIME query.
      }
    }

    return 'video/webm';
  }
}

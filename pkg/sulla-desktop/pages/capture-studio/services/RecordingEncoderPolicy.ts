// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { QualityPreset } from '../composables/useMediaSources';

export type RecordingVideoSourceType = 'camera' | 'screen';
export type RecordingContainer = 'mp4' | 'webm';

export interface RecordingEncoderSelection {
  mimeType: string;
  container: RecordingContainer;
  videoBitsPerSecond: number;
  width: number;
  height: number;
  frameRate: number;
}

export interface RecordingBitrateTier {
  /** Highest pixel count (width × height) this tier covers. */
  maxPixels: number;
  cameraMbps: number;
  screenMbps: number;
}

/**
 * The ONE place recording bitrates live (30 fps targets; ×1.5 above 30 fps).
 * Change a number here to change the quality/file-size trade-off.
 */
export const RECORDING_BITRATE_TIERS: readonly RecordingBitrateTier[] = Object.freeze([
  { maxPixels: 1280 * 720, cameraMbps: 8, screenMbps: 8 },
  { maxPixels: 1920 * 1080, cameraMbps: 16, screenMbps: 10 },
  { maxPixels: 2560 * 1440, cameraMbps: 24, screenMbps: 14 },
  { maxPixels: 6_000_000, cameraMbps: 30, screenMbps: 18 }, // 14" MacBook Pro Retina (3024×1964)
  { maxPixels: 3840 * 2160, cameraMbps: 45, screenMbps: 24 },
  { maxPixels: Number.POSITIVE_INFINITY, cameraMbps: 60, screenMbps: 32 }, // 16" Retina, 5K, 6K
]);

interface RecordingTrackSettingsProvider {
  getSettings?: () => MediaTrackSettings;
}

interface EncoderCandidate {
  container: RecordingContainer;
  /** Codec string without audio; audio variant appends ",opus" (WebM) or ",mp4a.40.2"/",opus" (MP4). */
  video: string;
  /** Hardware H.264 (VideoToolbox) tops out around 4096×2304; larger frames skip H.264. */
  h264: boolean;
}

/**
 * Selects the recorder container/codec and bitrate from the source track's real capture size.
 * H.264 in MP4 first (macOS hardware encoder, plays in every browser when shared), HEVC MP4 for
 * frames above the H.264 limit, then VP9/VP8 WebM.
 */
export class RecordingEncoderPolicy {
  private static readonly H264_MAX_WIDTH = 4096;
  private static readonly H264_MAX_HEIGHT = 2304;
  /** H.264 level 5.1 macroblock-rate limit; above it (4K60, 4096×2160@30) use level 5.2. */
  private static readonly H264_LEVEL_51_MB_PER_SECOND = 983_040;
  private static readonly DEFAULT_SIZE = Object.freeze({ width: 1920, height: 1080, frameRate: 30 });

  private readonly presetSizes: Readonly<Partial<Record<QualityPreset, { width: number; height: number }>>> = Object.freeze({
    '480p':  { width: 854, height: 480 },
    '720p':  { width: 1280, height: 720 },
    '1080p': { width: 1920, height: 1080 },
    '4k':    { width: 3840, height: 2160 },
    // Only used when a track reports no size (e.g. a generator track before its first frame).
    highest: { width: 3840, height: 2160 },
  });

  private readonly candidates: readonly EncoderCandidate[] = Object.freeze([
    { container: 'mp4', video: 'avc1.640033', h264: true },
    { container: 'mp4', video: 'avc1', h264: true },
    { container: 'mp4', video: 'hvc1', h264: false },
    { container: 'webm', video: 'vp9', h264: false },
    { container: 'webm', video: 'vp8', h264: false },
  ]);

  constructor(
    private readonly supportsMimeType: (mimeType: string) => boolean = mimeType =>
      typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mimeType),
    private readonly tiers: readonly RecordingBitrateTier[] = RECORDING_BITRATE_TIERS,
  ) {}

  select(
    track: RecordingTrackSettingsProvider,
    sourceType: RecordingVideoSourceType,
    quality: QualityPreset = 'auto',
    includesAudio = false,
  ): RecordingEncoderSelection {
    const settings = this.readSettings(track);
    const fallback = this.presetSizes[quality] ?? RecordingEncoderPolicy.DEFAULT_SIZE;
    const width = this.positive(settings.width, fallback.width);
    const height = this.positive(settings.height, fallback.height);
    const frameRate = Math.min(60, this.positive(settings.frameRate, RecordingEncoderPolicy.DEFAULT_SIZE.frameRate));
    const { mimeType, container } = this.selectMimeType(width, height, includesAudio, frameRate);

    return { mimeType, container, videoBitsPerSecond: this.bitrate(width, height, frameRate, sourceType), width, height, frameRate };
  }

  /** Candidates after `failedMimeType` that still fit this frame size, for a retry when a recorder errors on start. */
  fallbackAfter(failedMimeType: string, width: number, height: number, includesAudio: boolean, frameRate = 30): { mimeType: string; container: RecordingContainer } | undefined {
    const list = this.supportedFor(width, height, includesAudio, frameRate);
    const index = list.findIndex(option => option.mimeType === failedMimeType);
    return index >= 0 ? list[index + 1] : undefined;
  }

  bitrate(width: number, height: number, frameRate: number, sourceType: RecordingVideoSourceType): number {
    const pixels = width * height;
    const tier = this.tiers.find(candidate => pixels <= candidate.maxPixels) ?? this.tiers[this.tiers.length - 1];
    const mbps = sourceType === 'screen' ? tier.screenMbps : tier.cameraMbps;
    const fpsFactor = frameRate > 30 ? 1.5 : 1;
    return Math.round(mbps * fpsFactor * 1_000_000);
  }

  private selectMimeType(width: number, height: number, includesAudio: boolean, frameRate: number): { mimeType: string; container: RecordingContainer } {
    return this.supportedFor(width, height, includesAudio, frameRate)[0] ?? { mimeType: 'video/webm', container: 'webm' };
  }

  private supportedFor(width: number, height: number, includesAudio: boolean, frameRate: number): { mimeType: string; container: RecordingContainer }[] {
    const fitsH264 = width <= RecordingEncoderPolicy.H264_MAX_WIDTH && height <= RecordingEncoderPolicy.H264_MAX_HEIGHT;
    const result: { mimeType: string; container: RecordingContainer }[] = [];
    for (const candidate of this.candidates) {
      if (candidate.h264 && !fitsH264) continue;
      for (const codecs of this.codecVariants(this.withH264Level(candidate, width, height, frameRate), includesAudio)) {
        const mimeType = `video/${ candidate.container };codecs=${ codecs }`;
        if (this.isSupported(mimeType)) {
          result.push({ mimeType, container: candidate.container });
          break;
        }
      }
    }
    return result;
  }

  private withH264Level(candidate: EncoderCandidate, width: number, height: number, frameRate: number): EncoderCandidate {
    if (candidate.video !== 'avc1.640033') return candidate;
    const macroblocksPerSecond = Math.ceil(width / 16) * Math.ceil(height / 16) * frameRate;
    return macroblocksPerSecond > RecordingEncoderPolicy.H264_LEVEL_51_MB_PER_SECOND ? { ...candidate, video: 'avc1.640034' } : candidate;
  }

  private codecVariants(candidate: EncoderCandidate, includesAudio: boolean): string[] {
    if (!includesAudio) return [candidate.video];
    return candidate.container === 'mp4'
      ? [`${ candidate.video },opus`, `${ candidate.video },mp4a.40.2`]
      : [`${ candidate.video },opus`];
  }

  private isSupported(mimeType: string): boolean {
    try { return this.supportsMimeType(mimeType); } catch { return false; }
  }

  private readSettings(track: RecordingTrackSettingsProvider): MediaTrackSettings {
    try { return track.getSettings?.() ?? {}; } catch { return {}; }
  }

  private positive(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
  }
}

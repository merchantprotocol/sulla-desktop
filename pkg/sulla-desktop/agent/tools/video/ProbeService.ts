// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MediaProcessRunner } from './MediaProcessRunner';
import { MediaToolchain } from './MediaToolchain';

export interface MediaProbe {
  container: string;
  duration: number;
  bitrate?: number;
  streams: Array<Record<string, unknown>>;
  loudness?: { integratedLufs?: number; truePeakDbfs?: number; lra?: number };
}

export class ProbeService {
  constructor(private readonly toolchain = new MediaToolchain(), private readonly runner = new MediaProcessRunner()) {}

  async inspect(input: string, measureLoudness = true, signal?: AbortSignal): Promise<MediaProbe> {
    const ffprobe = await this.toolchain.requireBinary('ffprobe');
    let result;
    try {
      result = await this.runner.run(ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', input], { timeoutMs: 60_000, signal });
    } catch (error) {
      throw new Error(`Could not probe ${ input }: ${ error instanceof Error ? error.message : String(error) }`);
    }
    let raw: any;
    try { raw = JSON.parse(result.stdout); } catch { throw new Error(`Could not probe ${ input }: ffprobe returned invalid JSON. ${ result.stderr.trim() }`); }
    if (!Array.isArray(raw.streams) || !raw.streams.length) throw new Error(`Could not probe ${ input }: ffprobe found no readable streams. ${ result.stderr.trim() }`);
    const streams: MediaProbe['streams'] = raw.streams.map((stream: any) => ({
      index: stream.index,
      type: stream.codec_type,
      codec: stream.codec_name,
      profile: stream.profile,
      width: stream.width,
      height: stream.height,
      pixelFormat: stream.pix_fmt,
      sampleRate: stream.sample_rate ? Number(stream.sample_rate) : undefined,
      channels: stream.channels,
      frameRate: stream.codec_type === 'video' ? this.frameRate(stream.avg_frame_rate, stream.r_frame_rate) : undefined,
      rotation: this.rotation(stream),
      bitrate: stream.bit_rate ? Number(stream.bit_rate) : undefined,
    }));
    const probe: MediaProbe = {
      container: String(raw.format?.format_name ?? 'unknown'),
      duration: Number(raw.format?.duration ?? 0),
      bitrate: raw.format?.bit_rate ? Number(raw.format.bit_rate) : undefined,
      streams,
    };
    if (measureLoudness && streams.some(stream => stream.type === 'audio')) probe.loudness = await this.loudness(input, signal);
    return probe;
  }

  async loudness(input: string, signal?: AbortSignal): Promise<{ integratedLufs?: number; truePeakDbfs?: number; lra?: number }> {
    const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
    const result = await this.runner.runFfmpeg(ffmpeg, ['-i', input, '-filter_complex', '[0:a:0]ebur128=peak=true', '-f', 'null', '-'], { timeoutMs: 60 * 60_000, signal });
    return this.parseLoudnessReport(result.stderr);
  }

  /**
   * ffmpeg 5.x configures the filter graph twice and the discarded first ebur128
   * instance prints an empty "Summary:" (I: -70.0 LUFS) before the real one, so
   * only the last summary block describes the measured audio.
   */
  parseLoudnessReport(report: string): { integratedLufs?: number; truePeakDbfs?: number; lra?: number } {
    const start = report.lastIndexOf('Summary:');
    const summary = start >= 0 ? report.slice(start) : report;
    return {
      integratedLufs: this.numberFrom(summary, /(?:^|\n)\s*I:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*LUFS/im),
      truePeakDbfs: this.numberFrom(summary, /(?:^|\n)\s*Peak:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*dBFS/im),
      lra: this.numberFrom(summary, /(?:^|\n)\s*LRA:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*LU/im),
    };
  }

  private frameRate(average?: string, nominal?: string): number {
    for (const value of [average, nominal]) {
      if (!value || value === '0/0') continue;
      const [rawNumerator, rawDenominator] = value.split('/');
      const numerator = Number(rawNumerator);
      const denominator = rawDenominator === undefined ? undefined : Number(rawDenominator);
      if (!Number.isFinite(numerator) || (denominator !== undefined && (!Number.isFinite(denominator) || denominator <= 0))) continue;
      const rate = denominator === undefined ? numerator : numerator / denominator;
      if (Number.isFinite(rate) && rate >= 1 && rate <= 240) return rate;
    }
    return 30;
  }

  private rotation(stream: any): number | undefined {
    const tag = Number(stream.tags?.rotate);
    if (Number.isFinite(tag)) return tag;
    const side = stream.side_data_list?.find((entry: any) => entry.rotation !== undefined);
    return side ? Number(side.rotation) : undefined;
  }

  private numberFrom(text: string, pattern: RegExp): number | undefined {
    const match = pattern.exec(text);
    if (!match || match[1] === 'inf' || match[1] === '-inf') return undefined;
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : undefined;
  }
}

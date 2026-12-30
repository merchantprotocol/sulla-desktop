// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import path from 'node:path/posix';
import { MediaOutputService } from './MediaOutputService';
import { MediaProcessRunner } from './MediaProcessRunner';
import { MediaResultService } from './MediaResultService';
import { MediaToolchain } from './MediaToolchain';
import { MediaValidationService } from './MediaValidationService';
import { CaptureSessionRepository } from './CaptureSessionRepository';
import { ProbeService } from './ProbeService';

export class AudioToolService {
  constructor(
    private readonly toolchain = new MediaToolchain(),
    private readonly runner = new MediaProcessRunner(),
    private readonly files = new MediaOutputService(),
    private readonly validation = new MediaValidationService(),
    private readonly probes = new ProbeService(),
    private readonly results = new MediaResultService(),
    private readonly sessions = new CaptureSessionRepository(),
  ) {}

  async syncAudio(video: string, audio?: string, options: { offsetMs?: number; manifest?: string; replaceAudio?: boolean; output?: string } = {}): Promise<Record<string, unknown>> {
    const discovered = await this.sessions.findManifest(video, options.manifest);
    if (discovered?.manifest.status === 'recording') {
      throw new Error(`Capture session is still recording; refusing to open or process ${ discovered.path }.`);
    }
    const source = await this.validation.media(video, 'video', 'video');
    const duration = this.validation.duration(source.probe, 'video');
    let micPath = audio;
    let offset = Number(options.offsetMs || 0);
    let sessionId: string | undefined;
    if (!micPath && discovered) {
      const mic = (discovered.manifest.streams || []).find((stream: any) => stream.type === 'mic');
      if (!mic?.filename) throw new Error(`no mic track in capture manifest: ${ discovered.path }`);
      micPath = path.isAbsolute(mic.filename) ? mic.filename : path.join(path.dirname(discovered.path), mic.filename);
      if (options.offsetMs === undefined) {
        const videoMeta = (discovered.manifest.streams || []).find((stream: any) => source.path.endsWith(stream.filename || '__none__'));
        offset = Number(mic.startOffset || 0) - Number(videoMeta?.startOffset || 0);
      }
      sessionId = String(discovered.manifest.sessionId || 'unknown');
    } else if (discovered && options.offsetMs === undefined) {
      const micMeta = (discovered.manifest.streams || []).find((stream: any) => stream.type === 'mic' && (stream.filename ? audio?.endsWith(stream.filename) : true));
      const videoMeta = (discovered.manifest.streams || []).find((stream: any) => source.path.endsWith(stream.filename || '__none__'));
      if (micMeta) offset = Number(micMeta.startOffset || 0) - Number(videoMeta?.startOffset || 0);
      sessionId = String(discovered.manifest.sessionId || 'unknown');
    }
    if (!micPath) throw new Error('sync_audio requires audio or a manifest with a mic track');
    const mic = await this.validation.media(micPath, 'audio', 'audio');
    const output = await this.files.allocate('sync-audio', 'mp4', options.output, [source.path, mic.path]);
    const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
    try {
      const delayFilter = offset >= 0 ? `adelay=${ Math.round(offset) }:all=1` : `atrim=start=${ Math.abs(offset) / 1000 },asetpts=PTS-STARTPTS`;
      const args = ['-i', source.path, '-i', mic.path, '-filter_complex', `[1:a:0]${ delayFilter }[synced]`, '-map', '0:v:0', '-map', options.replaceAudio === false ? '0:a?' : '[synced]'];
      if (options.replaceAudio === false) args.push('-map', '[synced]');
      args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-t', String(duration), '-movflags', '+faststart', output);
      await this.runner.runFfmpeg(ffmpeg, args);
      const result = await this.results.output(output, { offsetAppliedMs: offset, sessionId, audioReplaced: options.replaceAudio !== false });
      const actualDuration = Number((result.verification as any).duration || 0);
      const durationDifference = Math.abs(actualDuration - duration);
      if (durationDifference > 0.1) throw new Error(`sync_audio output duration differs by ${ durationDifference.toFixed(3) } seconds`);
      (result.verification as Record<string, unknown>).durationDifference = durationDifference;
      (result.verification as Record<string, unknown>).durationToleranceSeconds = 0.1;
      return result;
    } catch (error) {
      await this.files.cleanup([output]);
      throw this.diskError(error, output);
    }
  }

  async cleanAudio(input: string, options: { denoise?: 'arnndn' | 'afftdn' | 'none'; targetLufs?: number; truePeak?: number; lra?: number; highpass?: number; output?: string } = {}): Promise<Record<string, unknown>> {
    const source = await this.validation.media(input, 'input', 'audio');
    const target = Number(options.targetLufs ?? -14);
    const peak = Number(options.truePeak ?? -1);
    if (target < -36 || target > -5 || peak < -9 || peak > 0) throw new Error('targetLufs or truePeak is outside a safe range');
    const inputVideo = source.probe.streams.some(stream => stream.type === 'video');
    const inputExt = inputVideo ? 'mp4' : (input.toLowerCase().endsWith('.wav') ? 'wav' : 'm4a');
    const output = await this.files.allocate('clean-audio', inputExt, options.output, [source.path], 2);
    // Two full PCM float intermediates live beside the output while it is built; reserve room for them up front.
    const audioStream = source.probe.streams.find(stream => stream.type === 'audio') as { sampleRate?: number; channels?: number } | undefined;
    const pcmBytes = Math.ceil(Number(source.probe.duration || 0) * Number(audioStream?.sampleRate || 48000) * Number(audioStream?.channels || 2) * 4 * 2);
    await this.files.requireFree(path.dirname(output), pcmBytes + await this.files.inputBytes([source.path]) * 2, output);
    const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
    const tag = randomUUID().slice(0, 8);
    const leveled = `${ output }.${ tag }.leveled.wav`;
    const gained = `${ output }.${ tag }.gained.wav`;
    await this.files.refuseExisting([leveled, gained]);
    const created: string[] = [];
    try {
      const chain: string[] = [];
      if (options.highpass !== undefined && Number(options.highpass) > 0) chain.push(`highpass=f=${ Math.min(500, Number(options.highpass)) }`);
      const denoise = options.denoise ?? 'arnndn';
      if (denoise === 'arnndn') {
        const model = await this.toolchain.requireModel('rnnoise/std.rnnn');
        chain.push(`arnndn=m=${ this.filterValue(model) }`);
      } else if (denoise === 'afftdn') chain.push('afftdn=nf=-25');
      // Gentle speech leveler: tames peaks so gain can reach the target before the limiter has to work hard.
      chain.push('acompressor=threshold=0.063:ratio=3:attack=5:release=120:makeup=1');
      created.push(leveled);
      await this.runner.runFfmpeg(ffmpeg, ['-i', source.path, '-map', '0:a:0', '-af', chain.join(','), '-c:a', 'pcm_f32le', leveled]);
      const plan = new LoudnessTargetPlan(target, peak);
      const first = await this.probes.loudness(leveled);
      if (first.integratedLufs === undefined) throw new Error('clean_audio could not measure the audio (silent or unreadable input)');
      let gain = plan.initialGain(first.integratedLufs);
      created.push(gained);
      for (let attempt = 0; attempt < LoudnessTargetPlan.maxAttempts; attempt += 1) {
        if (attempt > 0) await this.files.cleanup([gained]);
        await this.runner.runFfmpeg(ffmpeg, ['-i', leveled, '-af', plan.gainFilter(gain), '-c:a', 'pcm_f32le', gained]);
        const measured = await this.probes.loudness(gained);
        if (measured.integratedLufs === undefined || plan.isClose(measured.integratedLufs)) break;
        gain = plan.nextGain(gain, measured.integratedLufs);
      }
      // No -shortest: a video keeps its full length even when its audio stream ends early.
      const args = ['-i', source.path, '-i', gained, '-map', '0:v?', '-map', '1:a:0'];
      if (inputVideo) args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
      else if (inputExt === 'wav') args.push('-c:a', 'pcm_s16le', '-ar', '48000');
      else args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
      if (inputExt !== 'wav') args.push('-movflags', '+faststart');
      args.push(output);
      await this.runner.runFfmpeg(ffmpeg, args);
      const loudness = await this.probes.loudness(output);
      if (loudness.integratedLufs === undefined || Math.abs(loudness.integratedLufs - target) > 1) {
        throw new Error(`clean_audio measured ${ loudness.integratedLufs ?? 'unknown' } LUFS at output; target is ${ target } ±1 LU`);
      }
      if (loudness.truePeakDbfs !== undefined && loudness.truePeakDbfs > peak + LoudnessTargetPlan.truePeakTolerance) {
        throw new Error(`clean_audio measured true peak ${ loudness.truePeakDbfs } dBTP at output; ceiling is ${ peak } dBTP`);
      }
      const warnings = options.lra !== undefined ? ['lra is deprecated and ignored; clean_audio uses a fixed speech leveler and reports measuredLra'] : [];
      return await this.results.output(output, { denoise, targetLufs: target, truePeakCeilingDbtp: peak, appliedGainDb: Math.round(gain * 100) / 100, measuredIntegratedLufs: loudness.integratedLufs, measuredTruePeakDbfs: loudness.truePeakDbfs, measuredLra: loudness.lra, loudnessPass: true }, warnings);
    } catch (error) {
      await this.files.cleanup([output]);
      throw this.diskError(error, output);
    } finally {
      await this.files.cleanup(created);
    }
  }

  private filterValue(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
  }

  private diskError(error: unknown, output: string): Error {
    const message = error instanceof Error ? error.message : String(error);
    return /No space left on device|ENOSPC|disk full/i.test(message) ? new Error(`disk full at ${ output }`) : (error instanceof Error ? error : new Error(message));
  }
}

/** Closed-loop gain plan that lands integrated loudness on target under a peak ceiling. */
export class LoudnessTargetPlan {
  static readonly maxAttempts = 4;
  static readonly tolerance = 0.4;
  /** Allowed AAC/inter-sample overshoot above the requested true-peak ceiling. */
  static readonly truePeakTolerance = 0.5;

  constructor(private readonly target: number, private readonly truePeak: number) {}

  initialGain(measuredLufs: number): number { return this.clamp(this.target - measuredLufs); }

  nextGain(currentGain: number, measuredLufs: number): number { return this.clamp(currentGain + (this.target - measuredLufs) * 1.3); }

  isClose(measuredLufs: number): boolean { return Math.abs(measuredLufs - this.target) <= LoudnessTargetPlan.tolerance; }

  /** alimiter limits sample peaks, so it sits 1 dB under the true-peak ceiling to leave inter-sample headroom. */
  gainFilter(gainDb: number): string {
    const limit = Math.pow(10, (this.truePeak - 1) / 20);
    return `volume=${ gainDb.toFixed(2) }dB,alimiter=limit=${ limit.toFixed(4) }:attack=5:release=50:level=false`;
  }

  private clamp(gainDb: number): number { return Math.max(-30, Math.min(40, gainDb)); }
}


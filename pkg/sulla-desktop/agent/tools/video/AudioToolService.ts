// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';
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

  async syncAudio(video: string, audio?: string, options: { offsetMs?: number; manifest?: string; replaceAudio?: boolean; output?: string; allowInProgress?: boolean } = {}): Promise<Record<string, unknown>> {
    const source = await this.validation.media(video, 'video', 'video', options.allowInProgress);
    const duration = this.validation.duration(source.probe, 'video');
    let micPath = audio;
    let offset = Number(options.offsetMs || 0);
    let sessionId: string | undefined;
    const discovered = await this.sessions.findManifest(source.path, options.manifest);
    if (discovered?.manifest.status === 'recording' && !options.allowInProgress) {
      throw new Error(`Capture session is still recording; refusing to edit ${ discovered.path }. Set allowInProgress:true only if you intentionally accept an unfinished file.`);
    }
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
    const mic = await this.validation.media(micPath, 'audio', 'audio', options.allowInProgress);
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

  async cleanAudio(input: string, options: { denoise?: 'arnndn' | 'afftdn' | 'none'; targetLufs?: number; truePeak?: number; lra?: number; highpass?: number; output?: string; allowInProgress?: boolean } = {}): Promise<Record<string, unknown>> {
    const source = await this.validation.media(input, 'input', 'audio', options.allowInProgress);
    const target = Number(options.targetLufs ?? -14);
    const peak = Number(options.truePeak ?? -1);
    const lra = Number(options.lra ?? 11);
    if (target < -36 || target > -5 || peak < -9 || peak > 0 || lra < 1 || lra > 20) throw new Error('targetLufs, truePeak or lra is outside a safe loudnorm range');
    const inputVideo = source.probe.streams.some(stream => stream.type === 'video');
    const inputExt = inputVideo ? 'mp4' : (input.toLowerCase().endsWith('.wav') ? 'wav' : 'm4a');
    const output = await this.files.allocate('clean-audio', inputExt, options.output, [source.path], 2);
    const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
    let filter = '';
    try {
      const chain: string[] = [];
      if (options.highpass !== undefined && Number(options.highpass) > 0) chain.push(`highpass=f=${ Math.min(500, Number(options.highpass)) }`);
      const denoise = options.denoise ?? 'arnndn';
      if (denoise === 'arnndn') {
        const model = await this.toolchain.requireModel('rnnoise/std.rnnn');
        chain.push(`arnndn=m=${ this.filterValue(model) }`);
      } else if (denoise === 'afftdn') chain.push('afftdn=nf=-25');
      const pre = chain.length ? `${ chain.join(',') },` : '';
      const first = await this.runner.runFfmpeg(ffmpeg, ['-i', source.path, '-af', `${ pre }loudnorm=I=${ target }:TP=${ peak }:LRA=${ lra }:print_format=json`, '-f', 'null', '-']);
      const measured = this.loudnormMeasurements(first.stderr);
      filter = `${ pre }loudnorm=I=${ target }:TP=${ peak }:LRA=${ lra }:measured_I=${ measured.input_i }:measured_TP=${ measured.input_tp }:measured_LRA=${ measured.input_lra }:measured_thresh=${ measured.input_thresh }:offset=${ measured.target_offset }:linear=true:print_format=summary`;
      const args = ['-i', source.path, '-map', '0:v?', '-map', '0:a:0', '-af', filter];
      if (inputVideo) args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
      else if (inputExt === 'wav') args.push('-c:a', 'pcm_s16le');
      else args.push('-c:a', 'aac', '-b:a', '192k');
      if (inputExt !== 'wav') args.push('-movflags', '+faststart');
      args.push(output);
      await this.runner.runFfmpeg(ffmpeg, args);
      const loudness = await this.probes.loudness(output);
      if (loudness.integratedLufs === undefined || Math.abs(loudness.integratedLufs - target) > 1) {
        throw new Error(`clean_audio measured ${ loudness.integratedLufs ?? 'unknown' } LUFS at output; target is ${ target } ±1 LU`);
      }
      return await this.results.output(output, { denoise: options.denoise ?? 'arnndn', targetLufs: target, measuredIntegratedLufs: loudness.integratedLufs, measuredTruePeakDbfs: loudness.truePeakDbfs, measuredLra: loudness.lra, loudnessPass: true });
    } catch (error) {
      await this.files.cleanup([output]);
      throw this.diskError(error, output);
    }
  }

  private loudnormMeasurements(report: string): Record<string, number> {
    const match = report.match(/\{[\s\S]*?"input_i"[\s\S]*?\}/);
    if (!match) throw new Error(`loudnorm did not return first-pass measurements: ${ report.slice(-1200) }`);
    const raw = JSON.parse(match[0]);
    const names = ['input_i', 'input_tp', 'input_lra', 'input_thresh', 'target_offset'];
    const values = Object.fromEntries(names.map(name => [name, Number(raw[name])]));
    if (names.some(name => !Number.isFinite(values[name]))) throw new Error('loudnorm returned invalid first-pass measurements');
    return values;
  }

  private filterValue(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
  }

  private diskError(error: unknown, output: string): Error {
    const message = error instanceof Error ? error.message : String(error);
    return /No space left on device|ENOSPC|disk full/i.test(message) ? new Error(`disk full at ${ output }`) : (error instanceof Error ? error : new Error(message));
  }
}

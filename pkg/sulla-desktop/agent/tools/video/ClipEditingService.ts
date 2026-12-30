// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path/posix';
import { MediaOutputService } from './MediaOutputService';
import { MediaProcessRunner } from './MediaProcessRunner';
import { MediaResultService } from './MediaResultService';
import { MediaToolchain } from './MediaToolchain';
import { MediaValidationService } from './MediaValidationService';

export interface EditSegment { start: number; end: number }

export class ClipEditingService {
  constructor(
    private readonly toolchain = new MediaToolchain(),
    private readonly runner = new MediaProcessRunner(),
    private readonly files = new MediaOutputService(),
    private readonly validation = new MediaValidationService(),
    private readonly results = new MediaResultService(),
  ) {}

  async frames(input: string, options: { times?: number[]; every?: number; count?: number; width?: number; output?: string } = {}): Promise<Record<string, unknown>> {
    const media = await this.validation.media(input, 'input', 'video');
    const duration = this.validation.duration(media.probe);
    const times = options.times?.length ? options.times : this.frameTimes(duration, options.every, options.count ?? 5);
    if (!times.length || times.length > 100) throw new Error('frames requires 1–100 timestamps');
    const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
    const root = options.output ? await this.frameBase(options.output) : undefined;
    const outputs: string[] = [];
    try {
      for (let index = 0; index < times.length; index += 1) {
        const at = Number(times[index]);
        if (!Number.isFinite(at) || at < 0 || at >= duration) throw new Error(`Frame timestamp ${ at } is outside the ${ duration.toFixed(3) } second clip`);
        const target = await this.files.allocate('frames', 'jpg', root ? `${ root }-${ String(index + 1).padStart(3, '0') }.jpg` : undefined, [media.path], 0.5);
        outputs.push(target);
        await this.runner.runFfmpeg(ffmpeg, ['-ss', String(at), '-i', media.path, '-frames:v', '1', '-vf', `scale='min(${ Math.max(16, Number(options.width || 1280)) },iw)':-2`, '-q:v', '2', target]);
      }
      const probe = await this.validation.media(outputs[0], 'extracted frame');
      return { ok: true, outputs, verification: { duration, frameCount: outputs.length, firstFrame: probe.probe }, warnings: [] };
    } catch (error) {
      await this.files.cleanup(outputs);
      throw this.diskError(error, outputs[0]);
    }
  }

  async contactSheet(input: string, options: { columns?: number; rows?: number; width?: number; output?: string } = {}): Promise<Record<string, unknown>> {
    const media = await this.validation.media(input, 'input', 'video');
    const duration = this.validation.duration(media.probe);
    const columns = Math.max(1, Math.min(12, Math.round(options.columns || 4)));
    const rows = Math.max(1, Math.min(12, Math.round(options.rows || 3)));
    const count = columns * rows;
    const width = Math.max(160, Math.min(1920, Math.round(options.width || 1280)));
    const step = Math.max(1, Math.floor(Number(media.probe.streams.find(stream => stream.type === 'video')?.frameRate || 30) * duration / count));
    const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
    const output = await this.files.allocate('contact-sheet', 'jpg', options.output, [media.path], 0.5);
    try {
      const filter = `select='not(mod(n\\,${ step }))',scale=${ width }:trunc(ow/dar/2)*2,drawtext=text='%{pts\\:hms}':x=8:y=h-20:fontsize=16:fontcolor=white:box=1:boxcolor=black@0.55,tile=${ columns }x${ rows }`;
      await this.runner.runFfmpeg(ffmpeg, ['-i', media.path, '-vf', filter, '-frames:v', '1', '-q:v', '2', output]);
      const probe = await this.validation.media(output, 'contact sheet');
      return { ok: true, outputs: [output], verification: { sourceDuration: duration, requestedFrames: count, contactSheet: probe.probe }, warnings: [] };
    } catch (error) {
      await this.files.cleanup([output]);
      throw this.diskError(error, output);
    }
  }

  async trim(input: string, options: { start: number; end?: number; duration?: number; accurate?: boolean; output?: string }): Promise<Record<string, unknown>> {
    const media = await this.validation.media(input, 'input', 'video');
    const total = this.validation.duration(media.probe);
    const start = Number(options.start);
    const end = options.end === undefined ? start + Number(options.duration) : Number(options.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > total + 0.05) throw new Error(`Invalid trim range ${ start }–${ end } for ${ total.toFixed(3) } second media`);
    const frameRate = Number(media.probe.streams.find(stream => stream.type === 'video')?.frameRate || 30);
    const output = await this.files.allocate('trim', 'mp4', options.output, [media.path]);
    const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
    try {
      const args = options.accurate === false
        ? ['-ss', String(start), '-i', media.path, '-t', String(end - start), '-map', '0:v?', '-map', '0:a?', '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', output]
        : ['-ss', String(start), '-i', media.path, '-t', String(end - start), '-map', '0:v?', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-fps_mode', 'cfr', '-r', String(frameRate), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', output];
      await this.runner.runFfmpeg(ffmpeg, args);
      const result = await this.results.output(output, { requestedRange: { start, end }, expectedDuration: end - start, durationToleranceSeconds: 0.1 });
      const actualDuration = Number((result.verification as any).duration || 0);
      if (options.accurate !== false && Math.abs(actualDuration - (end - start)) > 0.1) throw new Error(`trim output duration differs by ${ Math.abs(actualDuration - (end - start)).toFixed(3) } seconds`);
      return result;
    } catch (error) {
      await this.files.cleanup([output]);
      throw this.diskError(error, output);
    }
  }

  async cut(input: string, segments: EditSegment[], mode: 'keep' | 'remove' = 'keep', output?: string): Promise<Record<string, unknown>> {
    const media = await this.validation.media(input, 'input', 'video');
    const duration = this.validation.duration(media.probe);
    const kept = mode === 'keep' ? this.validSegments(segments, duration) : this.complement(this.validSegments(segments, duration), duration);
    if (!kept.length) throw new Error('cut leaves no media to write');
    const target = await this.files.allocate('cut', 'mp4', output, [media.path], 3);
    const edlPath = `${ target }.edl.json`;
    await this.files.refuseExisting([edlPath]);
    try {
      await this.files.writeFile(edlPath, `${ JSON.stringify({ source: media.path, mode, segments: kept }, null, 2) }\n`);
      const rendered = await this.concatSegments([{ source: media.path, segments: kept }], target);
      if (rendered.durationDifference > 0.1) throw new Error(`cut output duration differs by ${ rendered.durationDifference.toFixed(3) } seconds`);
      return await this.results.output(target, { editDecisionList: edlPath, expectedDuration: rendered.expectedDuration, durationDifference: rendered.durationDifference, durationToleranceSeconds: 0.1 });
    } catch (error) {
      await this.files.cleanup([target, edlPath]);
      throw this.diskError(error, target);
    }
  }

  async concat(inputs: string[] | undefined, segmentList: string | undefined, output?: string, crossfade = 0): Promise<Record<string, unknown>> {
    let sources: Array<{ source: string; segments?: EditSegment[] }>;
    if (segmentList) {
      const listPath = await this.files.validateInput(segmentList, 'segmentList');
      const parsed = JSON.parse(await this.files.readFile(listPath));
      if (Array.isArray(parsed.inputs)) sources = parsed.inputs.map((file: string) => ({ source: file }));
      else if (parsed.source && Array.isArray(parsed.segments)) sources = [{ source: parsed.source, segments: parsed.segments }];
      else throw new Error(`segmentList must contain {source,segments} or {inputs}: ${ listPath }`);
    } else sources = (inputs || []).map(source => ({ source }));
    if (!sources.length) throw new Error('concat requires inputs or segmentList');
    const checked = await Promise.all(sources.map(async source => ({ ...source, source: (await this.validation.media(source.source, 'input', 'video')).path })));
    const target = await this.files.allocate('concat', 'mp4', output, checked.map(source => source.source), 4);
    try {
      const rendered = await this.concatSegments(checked, target, crossfade);
      if (rendered.durationDifference > 0.1) throw new Error(`concat output duration differs by ${ rendered.durationDifference.toFixed(3) } seconds`);
      return await this.results.output(target, { expectedDuration: rendered.expectedDuration, durationDifference: rendered.durationDifference, durationToleranceSeconds: 0.1 });
    } catch (error) {
      await this.files.cleanup([target]);
      throw this.diskError(error, target);
    }
  }

  private async concatSegments(sources: Array<{ source: string; segments?: EditSegment[] }>, target: string, crossfade = 0): Promise<{ expectedDuration: number; durationDifference: number }> {
    const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
    const parts: string[] = [];
    const partDurations: number[] = [];
    let expectedDuration = 0;
    if (!Number.isFinite(crossfade) || crossfade < 0 || crossfade > 30) throw new Error('crossfade must be between 0 and 30 seconds');
    const firstSource = await this.validation.media(sources[0]?.source, 'input', 'video');
    const firstVideo = firstSource.probe.streams.find(stream => stream.type === 'video');
    const outputFrameRate = Number(firstVideo?.frameRate || 30);
    const outputWidth = Math.max(2, Math.floor(Number(firstVideo?.width || 1280) / 2) * 2);
    const outputHeight = Math.max(2, Math.floor(Number(firstVideo?.height || 720) / 2) * 2);
    await this.files.refuseExisting([`${ target }.concat.txt`]);
    try {
      for (const source of sources) {
        const media = await this.validation.media(source.source, 'input', 'video');
        const duration = this.validation.duration(media.probe);
        const segments = source.segments || [{ start: 0, end: duration }];
        for (const segment of segments) {
          const length = segment.end - segment.start;
          if (length <= 0) continue;
          const part = `${ target }.part-${ parts.length + 1 }.mp4`;
          const hasAudio = media.probe.streams.some(stream => stream.type === 'audio');
          const args = ['-ss', String(segment.start), '-i', media.path];
          if (!hasAudio) args.push('-f', 'lavfi', '-t', String(length), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
          args.push('-vf', `scale=${ outputWidth }:${ outputHeight }:force_original_aspect_ratio=decrease,pad=${ outputWidth }:${ outputHeight }:(ow-iw)/2:(oh-ih)/2,fps=${ outputFrameRate}`);
          args.push('-t', String(length), '-map', '0:v:0', '-map', hasAudio ? '0:a:0?' : '1:a:0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr', '-r', String(outputFrameRate), '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', part);
          await this.runner.runFfmpeg(ffmpeg, args);
          parts.push(part);
          partDurations.push(length);
          expectedDuration += length;
        }
      }
      if (!parts.length) throw new Error('No valid media segments were produced');
      if (crossfade > 0) {
        if (parts.length < 2) throw new Error('crossfade needs at least two kept segments');
        if (crossfade >= Math.min(...partDurations)) throw new Error('crossfade must be shorter than every segment');
        const args: string[] = [];
        for (const part of parts) args.push('-i', part);
        const filters: string[] = [];
        let video = '[0:v]';
        let audio = '[0:a]';
        let accumulated = partDurations[0];
        for (let index = 1; index < parts.length; index += 1) {
          const nextVideo = `[v${ index }]`;
          const nextAudio = `[a${ index }]`;
          filters.push(`${ video }[${ index }:v]xfade=transition=fade:duration=${ crossfade }:offset=${ accumulated - crossfade }${ nextVideo }`);
          filters.push(`${ audio }[${ index }:a]acrossfade=d=${ crossfade }${ nextAudio }`);
          video = nextVideo;
          audio = nextAudio;
          accumulated += partDurations[index] - crossfade;
        }
        expectedDuration -= crossfade * (parts.length - 1);
        args.push('-filter_complex', filters.join(';'), '-map', video, '-map', audio, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-fps_mode', 'cfr', '-r', String(outputFrameRate), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', target);
        await this.runner.runFfmpeg(ffmpeg, args);
      } else {
        const list = `${ target }.concat.txt`;
        await this.files.writeFile(list, parts.map(file => `file '${ file.replace(/'/g, "'\\''") }'`).join('\n') + '\n');
        await this.runner.runFfmpeg(ffmpeg, ['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', target]);
        await this.files.cleanup([list]);
      }
      await this.files.cleanup(parts);
      const final = await this.validation.media(target, 'concat output', 'video');
      return { expectedDuration, durationDifference: Math.abs(final.probe.duration - expectedDuration) };
    } catch (error) {
      await this.files.cleanup([...parts, `${ target }.concat.txt`]);
      throw error;
    }
  }

  private validSegments(segments: EditSegment[], duration: number): EditSegment[] {
    if (!Array.isArray(segments) || !segments.length) throw new Error('segments must contain at least one {start,end} pair');
    const sorted = segments.map(segment => ({ start: Number(segment.start), end: Number(segment.end) })).sort((a, b) => a.start - b.start);
    let lastEnd = -1;
    for (const segment of sorted) {
      if (!Number.isFinite(segment.start) || !Number.isFinite(segment.end) || segment.start < 0 || segment.end <= segment.start || segment.end > duration + 0.05 || segment.start < lastEnd) throw new Error(`Invalid or overlapping segment ${ segment.start }–${ segment.end }`);
      lastEnd = segment.end;
    }
    return sorted.map(segment => ({ start: segment.start, end: Math.min(segment.end, duration) }));
  }

  private complement(removed: EditSegment[], duration: number): EditSegment[] {
    const kept: EditSegment[] = [];
    let cursor = 0;
    for (const segment of removed) {
      if (segment.start > cursor) kept.push({ start: cursor, end: segment.start });
      cursor = segment.end;
    }
    if (cursor < duration) kept.push({ start: cursor, end: duration });
    return kept;
  }

  private frameTimes(duration: number, every?: number, count = 5): number[] {
    if (every && every > 0) {
      const values: number[] = [];
      for (let at = 0; at < duration && values.length < 100; at += every) values.push(at);
      return values;
    }
    const total = Math.max(1, Math.min(30, Math.round(count)));
    return Array.from({ length: total }, (_, index) => total === 1 ? 0 : duration * index / total);
  }

  private async frameBase(output: string): Promise<string> {
    const resolved = await this.files.resolvePath(output);
    return /\.[a-z0-9]{2,5}$/i.test(resolved) ? resolved.replace(/\.[^.]+$/, '') : resolved;
  }

  private diskError(error: unknown, output?: string): Error {
    const message = error instanceof Error ? error.message : String(error);
    return /No space left on device|ENOSPC|disk full/i.test(message) ? new Error(`disk full at ${ output || 'requested output path' }`) : (error instanceof Error ? error : new Error(message));
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { open, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MediaOutputService } from './MediaOutputService';
import { MediaProcessRunner } from './MediaProcessRunner';
import { MediaResultService } from './MediaResultService';
import { MediaToolchain } from './MediaToolchain';
import { MediaValidationService } from './MediaValidationService';
import { ProbeService } from './ProbeService';
import { SubtitleBuilder } from './SubtitleBuilder';
import { TranscriptService, type TranscriptData } from './TranscriptService';

interface OverlayItem { type: string; text?: string; image?: string; start: number; end: number; position?: string | { x?: number; y?: number }; style?: Record<string, unknown>; duration?: number }

export class VisualToolService {
  constructor(
    private readonly toolchain = new MediaToolchain(),
    private readonly runner = new MediaProcessRunner(),
    private readonly files = new MediaOutputService(),
    private readonly validation = new MediaValidationService(),
    private readonly probes = new ProbeService(),
    private readonly results = new MediaResultService(),
    private readonly transcripts = new TranscriptService(),
    private readonly subtitles = new SubtitleBuilder(),
  ) {}

  async reframe(input: string, options: { aspect?: string; width?: number; height?: number; focus?: string | { x: number; y: number }; punchIn?: Array<{ start: number; end: number; zoom: number }>; output?: string } = {}): Promise<Record<string, unknown>> {
    const media = await this.validation.media(input, 'input', 'video');
    if ((options.width === undefined) !== (options.height === undefined)) throw new Error('width and height must be supplied together');
    const [width, height] = this.dimensions(options.aspect, options.width, options.height);
    const videoStream = media.probe.streams.find(stream => stream.type === 'video');
    const frameRate = Number(videoStream?.frameRate || 30);
    const focus = typeof options.focus === 'object' && options.focus ? options.focus : { x: 0.5, y: 0.5 };
    const fx = Number(focus.x);
    const fy = Number(focus.y);
    if (!Number.isFinite(fx) || !Number.isFinite(fy) || fx < 0 || fx > 1 || fy < 0 || fy > 1) throw new Error('focus x/y must be normalized to 0..1');
    const warnings = options.focus === 'face' ? ['Face focus is unavailable in this fallback; center focus was used.'] : [];
    let filter = `crop=w='if(gt(iw/ih,${ width }/${ height }),ih*${ width }/${ height },iw)':h='if(gt(iw/ih,${ width }/${ height }),ih,iw*${ height }/${ width })':x='(iw-ow)*${ fx }':y='(ih-oh)*${ fy }',scale=${ width }:${ height },setsar=1`;
    if (options.punchIn?.length) {
      const expression = options.punchIn.map(item => `if(between(on/${ frameRate },${ Number(item.start) },${ Number(item.end) }),${ Math.max(1, Math.min(4, Number(item.zoom))) },`).join('') + '1' + ')'.repeat(options.punchIn.length);
      filter += `,zoompan=z='${ expression }':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${ width }x${ height }:fps=${ frameRate }`;
    }
    const output = await this.files.allocate('reframe', 'mp4', options.output, [media.path]);
    const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
    try {
      await this.runner.runFfmpeg(ffmpeg, ['-i', media.path, '-vf', filter, '-map', '0:v:0', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr', '-r', String(frameRate), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', output]);
      return await this.results.output(output, { requestedResolution: `${ width }x${ height }`, focus: options.focus || 'center', punchInCount: options.punchIn?.length || 0 }, warnings);
    } catch (error) {
      await this.files.cleanup([output]);
      throw this.diskError(error, output);
    }
  }

  async removeOrBlurBackground(input: string, options: { mode: 'blur' | 'remove' | 'replace'; background?: string; blur?: number; output?: string }): Promise<Record<string, unknown>> {
    if (options.mode === 'replace' && !options.background) throw new Error('replace mode requires background image or #RRGGBB color');
    if (options.background && !/^#[0-9a-f]{6}$/i.test(options.background)) await this.validation.media(options.background, 'background image');
    const media = await this.validation.media(input, 'input', 'video');
    const output = await this.files.allocate('background', 'mp4', options.output, [media.path], 3);
    const temp = `${ output }.segmented.mp4`;
    const segment = await this.toolchain.requireBinary('sulla-segment');
    await this.toolchain.requireModel('selfie_multiclass_256x256.tflite');
    const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
    try {
      const args = ['--input', media.path, '--output', temp, '--mode', options.mode];
      if (options.background) args.push('--background', options.background);
      if (options.blur !== undefined) args.push('--blur', String(Math.max(0, Math.min(100, Number(options.blur)))));
      const result = await this.runner.run(segment, args, { timeoutMs: 60 * 60_000, inactivityMs: 60 * 60_000 });
      let segmentation: Record<string, unknown> = {};
      try { segmentation = JSON.parse(result.stdout.trim().split('\n').at(-1) || '{}'); } catch { throw new Error(`sulla-segment returned invalid JSON verification: ${ result.stdout.slice(-1000) }`); }
      const tempProbe = await this.validation.media(temp, 'segmentation output', 'video');
      const audioArgs = media.probe.streams.some(stream => stream.type === 'audio') ? ['-i', media.path, '-map', '0:v:0', '-map', '1:a:0?'] : ['-map', '0:v:0', '-an'];
      await this.runner.runFfmpeg(ffmpeg, ['-i', temp, ...audioArgs, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', output]);
      return await this.results.output(output, { mode: options.mode, segmentation, sourceDuration: media.probe.duration, segmentedDuration: tempProbe.probe.duration });
    } catch (error) {
      await this.files.cleanup([output]);
      throw this.diskError(error, output);
    } finally {
      await this.files.cleanup([temp]);
    }
  }

  async captions(input: string, options: { output?: string; burnIn?: boolean; video?: string; maxCharsPerLine?: number; maxLines?: number; style?: Record<string, unknown> } = {}): Promise<Record<string, unknown>> {
    let transcript: TranscriptData;
    let sourceVideo = options.video;
    try {
      const raw = JSON.parse(await readFile(input, 'utf8'));
      transcript = this.transcripts.parseTranscript(raw.transcript || raw, true);
    } catch {
      const media = await this.validation.media(input, 'input', 'video');
      sourceVideo = sourceVideo || media.path;
      const generated = await this.transcripts.transcribe(media.path, { wordTimestamps: true });
      transcript = generated.transcript as TranscriptData;
    }
    const captionSegments = this.subtitles.build(transcript.segments, Number(options.maxCharsPerLine || 42), Number(options.maxLines || 2));
    if (!captionSegments.length) throw new Error('No transcript segments were available for captions');
    const srt = await this.files.allocate('captions', 'srt', options.output, [], 0.1);
    const outputs = [srt];
    let videoOutput: string | undefined;
    try {
      await writeFile(srt, this.subtitles.toSrt(captionSegments), 'utf8');
      let verification: Record<string, unknown> = { captionSegments: captionSegments.length, durationCovered: captionSegments.at(-1)?.end, maxCharsPerLine: options.maxCharsPerLine || 42, maxLines: options.maxLines || 2 };
      if (options.burnIn) {
        if (!sourceVideo) throw new Error('burnIn requires video when input is a transcript JSON file');
        const media = await this.validation.media(sourceVideo, 'video', 'video');
        videoOutput = await this.files.allocate('captions-burned', 'mp4', undefined, [media.path, srt]);
        outputs.push(videoOutput);
        const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
        const style = this.captionStyle(options.style || {});
        const filterPath = srt.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/:/g, '\\:');
        const frameRate = Number(media.probe.streams.find(stream => stream.type === 'video')?.frameRate || 30);
        await this.runner.runFfmpeg(ffmpeg, ['-i', media.path, '-vf', `subtitles='${ filterPath }':force_style='${ style }'`, '-map', '0:v:0', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-fps_mode', 'cfr', '-r', String(frameRate), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', videoOutput]);
        verification = { ...verification, burnIn: true, burnedVideo: videoOutput, video: (await this.results.output(videoOutput)).verification };
      }
      const srtStat = await stat(srt);
      return { ok: true, outputs, verification: { ...verification, subtitleFileSize: srtStat.size }, warnings: [] };
    } catch (error) {
      await this.files.cleanup(outputs);
      throw this.diskError(error, videoOutput || srt);
    }
  }

  async overlay(input: string, items: OverlayItem[], output?: string): Promise<Record<string, unknown>> {
    const media = await this.validation.media(input, 'input', 'video');
    if (!Array.isArray(items) || !items.length) throw new Error('overlay requires at least one item');
    const target = await this.files.allocate('overlay', 'mp4', output, [media.path], 3);
    const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
    const inputs: string[] = [];
    const filters: string[] = [];
    const endCard = items.find(item => item.type === 'end_card');
    const requestedEndCardDuration = Number(endCard?.duration || 5);
    const endCardDuration = endCard ? Math.max(1, Math.min(30, Number.isFinite(requestedEndCardDuration) ? requestedEndCardDuration : 5)) : 0;
    let current = '[0:v]';
    let count = 0;
    try {
      if (endCard) {
        current = '[v0]';
        filters.push(`[0:v]tpad=stop_mode=clone:stop_duration=${ endCardDuration }${ current }`);
      }
      for (const item of items) {
        if (!Number.isFinite(Number(item.start)) || !Number.isFinite(Number(item.end)) || Number(item.end) <= Number(item.start)) throw new Error(`overlay item has invalid start/end: ${ JSON.stringify(item) }`);
        const enable = `enable='between(t,${ Number(item.start) },${ Number(item.end) })'`;
        if (item.type === 'logo') {
          const logo = await this.validation.media(item.image, 'logo image');
          inputs.push(logo.path);
          const imageIndex = inputs.length;
          const xy = this.position(item.position, 'logo');
          const next = `[v${ ++count }]`;
          filters.push(`${ current }[${ imageIndex }:v]overlay=${ xy.x }:${ xy.y }:${ enable }${ next }`);
          current = next;
        } else {
          if (item.type !== 'text' && item.type !== 'lower_third' && item.type !== 'end_card') throw new Error(`Unsupported overlay item type: ${ item.type }`);
          if (!item.text?.trim()) throw new Error(`${ item.type } overlay requires text`);
          const style = item.style || {};
          const position = this.position(item.position, item.type);
          let chain = '';
          if (item.type === 'lower_third') chain += `drawbox=x=0:y=h*0.72:w=iw:h=ih*0.2:color=black@0.65:t=fill:${ enable },`;
          if (item.type === 'end_card') {
            const start = media.probe.duration;
            const end = start + endCardDuration;
            chain += `drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='between(t,${ start },${ end })',`;
            chain += `drawtext=text='${ this.filterText(item.text) }':x=(w-text_w)/2:y=(h-text_h)/2:fontsize=${ Number(style.size || 42) }:fontcolor=${ this.filterText(String(style.color || 'white')) }:enable='between(t,${ start },${ end })'`;
          } else chain += `drawtext=text='${ this.filterText(item.text) }':x=${ position.x }:y=${ position.y }:fontsize=${ Number(style.size || 32) }:fontcolor=${ this.filterText(String(style.color || 'white')) }:borderw=${ Number(style.outline || 2) }:bordercolor=black:${ enable }`;
          const next = `[v${ ++count }]`;
          filters.push(`${ current }${ chain }${ next }`);
          current = next;
        }
      }
      const args = ['-i', media.path];
      inputs.forEach(file => args.push('-i', file));
      args.push('-filter_complex', filters.join(';'), '-map', current, '-map', '0:a?');
      if (endCard && media.probe.streams.some(stream => stream.type === 'audio')) args.push('-af', `apad=pad_dur=${ endCardDuration }`);
      const frameRate = Number(media.probe.streams.find(stream => stream.type === 'video')?.frameRate || 30);
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-fps_mode', 'cfr', '-r', String(frameRate), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', target);
      await this.runner.runFfmpeg(ffmpeg, args);
      return await this.results.output(target, { itemCount: items.length, types: items.map(item => item.type) });
    } catch (error) {
      await this.files.cleanup([target]);
      throw this.diskError(error, target);
    }
  }

  async export(input: string, preset: 'youtube_1080p' | 'vertical_1080x1920' | 'web_preview', output?: string): Promise<Record<string, unknown>> {
    const media = await this.validation.media(input, 'input', 'video');
    const sourceDuration = this.validation.duration(media.probe, 'video');
    const target = await this.files.allocate('export', 'mp4', output, [media.path], 3);
    const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
    const config = preset === 'youtube_1080p'
      ? { width: 1920, height: 1080, filter: 'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1', crf: 18, maxrate: '12M', bufsize: '24M', audio: '192k' }
      : preset === 'vertical_1080x1920'
        ? { width: 1080, height: 1920, filter: 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1', crf: 18, maxrate: '12M', bufsize: '24M', audio: '192k' }
      : { width: 1280, height: 720, filter: 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1', crf: 28, maxrate: '4M', bufsize: '8M', audio: '128k' };
    try {
      const hasAudio = media.probe.streams.some(stream => stream.type === 'audio');
      const args = ['-i', media.path];
      if (!hasAudio) args.push('-f', 'lavfi', '-t', String(sourceDuration), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
      const frameRate = Number(media.probe.streams.find(stream => stream.type === 'video')?.frameRate || 30);
      args.push('-map', '0:v:0', '-map', hasAudio ? '0:a:0?' : '1:a:0', '-vf', config.filter, '-c:v', 'libx264', ...(preset === 'youtube_1080p' ? ['-profile:v', 'high'] : []), '-preset', 'medium', '-crf', String(config.crf), '-maxrate', config.maxrate, '-bufsize', config.bufsize, '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr', '-r', String(frameRate), '-c:a', 'aac', '-b:a', config.audio, '-ar', '48000', '-ac', '2', '-movflags', '+faststart', target);
      await this.runner.runFfmpeg(ffmpeg, args, { timeoutMs: 60 * 60_000 });
      const probe = await this.probes.inspect(target, true);
      const video = probe.streams.find(stream => stream.type === 'video');
      const audio = probe.streams.find(stream => stream.type === 'audio');
      const faststart = await this.hasFaststart(target);
      if (Number(video?.width) !== config.width || Number(video?.height) !== config.height) throw new Error(`export resolution mismatch for ${ preset }: got ${ video?.width }x${ video?.height }`);
      if (video?.codec !== 'h264') throw new Error(`export expected H.264 but produced ${ video?.codec || 'no video' }`);
      if (!audio || audio.codec !== 'aac' || Number(audio.sampleRate) !== 48000 || Number(audio.channels) !== 2) throw new Error('export expected AAC 48 kHz stereo audio');
      if (preset === 'youtube_1080p' && String(video.profile || '').toLowerCase() !== 'high') throw new Error(`export expected H.264 High profile but produced ${ video?.profile || 'unknown' }`);
      if (video.pixelFormat !== 'yuv420p') throw new Error(`export expected yuv420p but produced ${ video.pixelFormat || 'unknown' }`);
      if (!faststart) throw new Error('export did not place the MP4 moov atom before media data');
      return await this.results.output(target, { preset, expectedResolution: `${ config.width }x${ config.height }`, expectedProfile: preset === 'youtube_1080p' ? 'High' : undefined, expectedPixelFormat: 'yuv420p', expectedAudio: 'AAC 48 kHz stereo', faststart, audioPresent: Boolean(audio), loudness: probe.loudness });
    } catch (error) {
      await this.files.cleanup([target]);
      throw this.diskError(error, target);
    }
  }

  private dimensions(aspect?: string, width?: number, height?: number): [number, number] {
    if (width && height) return [this.even(width), this.even(height)];
    const [w, h] = String(aspect || '16:9').split(':').map(Number);
    if (!w || !h || !Number.isFinite(w) || !Number.isFinite(h)) throw new Error('aspect must be a ratio such as 16:9 or width and height must both be supplied');
    const base = w > h ? 1920 : 1080;
    return w > h ? [base, this.even(base * h / w)] : [this.even(base * w / h), 1920];
  }

  private even(value: number): number {
    const rounded = Math.round(Number(value));
    if (rounded < 2 || rounded > 7680) throw new Error('width and height must be between 2 and 7680 pixels');
    return rounded - rounded % 2;
  }

  private captionStyle(style: Record<string, unknown>): string {
    const size = Math.max(12, Math.min(96, Number(style.size || 28)));
    const position = style.position === 'top' ? 8 : 2;
    const outline = Math.max(0, Math.min(8, Number(style.outline || 2)));
    return `FontName=${ String(style.font || 'Arial').replace(/[,'\\]/g, '') },FontSize=${ size },PrimaryColour=${ this.assColor(String(style.color || 'white')) },OutlineColour=&H00000000,BorderStyle=1,Outline=${ outline },Alignment=${ position }`;
  }

  private assColor(value: string): string {
    const colors: Record<string, string> = { white: '&H00FFFFFF', black: '&H00000000', yellow: '&H0000FFFF', cyan: '&H00FFFF00' };
    return colors[value.toLowerCase()] || '&H00FFFFFF';
  }

  private filterText(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/:/g, '\\:').replace(/,/g, '\\,').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
  }

  private position(position: OverlayItem['position'], type: string): { x: string; y: string } {
    if (typeof position === 'object' && position) {
      const x = Number(position.x);
      const y = Number(position.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('overlay position object must contain numeric x and y coordinates');
      return { x: String(Math.round(x)), y: String(Math.round(y)) };
    }
    if (position === 'top') return { x: '(w-text_w)/2', y: 'h*0.08' };
    if (position === 'center') return { x: '(w-text_w)/2', y: '(h-text_h)/2' };
    if (position === 'left') return { x: 'w*0.06', y: 'h*0.88' };
    if (position === 'right') return { x: 'w*0.94-text_w', y: 'h*0.88' };
    return { x: type === 'logo' ? 'W-w-24' : '(w-text_w)/2', y: type === 'lower_third' ? 'h*0.78' : 'h*0.88' };
  }

  private async hasFaststart(file: string): Promise<boolean> {
    const handle = await open(file, 'r');
    try {
      const buffer = Buffer.alloc(4 * 1024 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const content = buffer.subarray(0, bytesRead).toString('latin1');
      const moov = content.indexOf('moov');
      const mdat = content.indexOf('mdat');
      return moov >= 0 && (mdat < 0 || moov < mdat);
    } finally { await handle.close(); }
  }

  private diskError(error: unknown, output: string): Error {
    const message = error instanceof Error ? error.message : String(error);
    return /No space left on device|ENOSPC|disk full/i.test(message) ? new Error(`disk full at ${ output }`) : (error instanceof Error ? error : new Error(message));
  }
}

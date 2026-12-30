// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import path from 'node:path/posix';
import { BackgroundOutputLock } from './BackgroundOutputLock';
import { MediaOutputService } from './MediaOutputService';
import { MediaProcessRunner } from './MediaProcessRunner';
import { MediaResultService } from './MediaResultService';
import { MediaToolchain } from './MediaToolchain';
import { MediaValidationService } from './MediaValidationService';
import { BackgroundRemovalPreflight } from './BackgroundRemovalPreflight';
import { ProbeService } from './ProbeService';
import { SubtitleBuilder } from './SubtitleBuilder';
import { TranscriptService, type TranscriptData } from './TranscriptService';
import type { MediaFileIdentity } from './ContainerMediaFileSystem';

interface CaptionLayout { forceStyle: string; fontPixels: number; marginPixels: number; maxCharsPerLine: number }
interface OverlayItem { type: string; text?: string; subtext?: string; image?: string; start: number; end: number; position?: string | { x?: number; y?: number }; style?: Record<string, unknown>; duration?: number }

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
    private readonly backgroundPreflight = new BackgroundRemovalPreflight(),
    backgroundOutputLock?: BackgroundOutputLock,
  ) {
    this.backgroundOutputLock = backgroundOutputLock ?? new BackgroundOutputLock(files);
  }

  private readonly backgroundOutputLock: BackgroundOutputLock;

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

  async removeOrBlurBackground(input: string, options: { mode: 'blur' | 'remove' | 'replace'; background?: string; blur?: number; output?: string }, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (options.mode === 'replace' && !options.background) throw new Error('replace mode requires background image or #RRGGBB color');
    if (options.background && !/^#[0-9a-f]{6}$/i.test(options.background)) await this.validation.media(options.background, 'background image', undefined, signal);
    const media = await this.validation.media(input, 'input', 'video', signal);
    this.backgroundPreflight.assertFits(media.probe);
    const output = await this.files.allocate('background', 'mp4', options.output, [media.path], 3);
    if (signal?.aborted) throw new Error('Action cancelled; background-removal output was not published.');
    const lock = await this.backgroundOutputLock.acquire(output);
    const operationSignal = signal ? AbortSignal.any([signal, lock.signal]) : lock.signal;
    const tempSegment = `${ output }.segmented-${ randomUUID() }.mp4`;
    const tempOutput = this.tempOutputPath(output);
    let publishedIdentity: MediaFileIdentity | undefined;
    try {
      if (await this.files.exists(output)) throw new Error(`Output already exists: ${ output }. Choose a new output path; this tool never overwrites.`);
      const segment = await this.toolchain.requireBinary('sulla-segment');
      const python = await this.toolchain.requirePython();
      await this.toolchain.requireModel('selfie_multiclass_256x256.tflite');
      const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
      const args = [segment, '--input', media.path, '--output', tempSegment, '--mode', options.mode];
      if (options.background) args.push('--background', options.background);
      if (options.blur !== undefined) args.push('--blur', String(Math.max(0, Math.min(100, Number(options.blur)))));
      const result = await this.runner.run(python, args, { timeoutMs: 30 * 60_000, inactivityMs: 60 * 60_000, signal: operationSignal });
      let segmentation: Record<string, unknown> = {};
      try { segmentation = JSON.parse(result.stdout.trim().split('\n').at(-1) || '{}'); } catch { throw new Error(`sulla-segment returned invalid JSON verification: ${ result.stdout.slice(-1000) }`); }
      const tempProbe = await this.validation.media(tempSegment, 'segmentation output', 'video', operationSignal);
      const audioArgs = media.probe.streams.some(stream => stream.type === 'audio') ? ['-i', media.path, '-map', '0:v:0', '-map', '1:a:0?'] : ['-map', '0:v:0', '-an'];
      await this.runner.runFfmpeg(ffmpeg, ['-i', tempSegment, ...audioArgs, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tempOutput], { signal: operationSignal });
      const verified = await this.results.output(tempOutput, { mode: options.mode, segmentation, sourceDuration: media.probe.duration, segmentedDuration: tempProbe.probe.duration }, [], operationSignal);
      if (operationSignal?.aborted) throw new Error('Action cancelled; background-removal output was not published.');
      publishedIdentity = await this.files.publish(tempOutput, output, { timeoutMs: 5_000, signal: operationSignal });
      if (operationSignal?.aborted) throw new Error('Action cancelled; background-removal output was not published.');
      return { ...verified, outputs: [output] };
    } catch (error) {
      if (publishedIdentity) await this.files.cleanupPublished(output, publishedIdentity);
      throw this.diskError(error, output);
    } finally {
      await this.files.cleanup([tempSegment, tempOutput]);
      await lock.release();
    }
  }

  private tempOutputPath(output: string): string {
    const extension = path.extname(output) || '.mp4';
    const stem = path.extname(output) ? output.slice(0, -extension.length) : output;
    return `${ stem }.partial-${ randomUUID() }${ extension }`;
  }

  async captions(input: string, options: { output?: string; srtOutput?: string; burnIn?: boolean; video?: string; maxCharsPerLine?: number; maxLines?: number; style?: Record<string, unknown> } = {}): Promise<Record<string, unknown>> {
    const subtitleExtension = /\.srt$/i;
    const warnings: string[] = [];
    let videoTarget = options.burnIn ? options.output : undefined;
    let srtTarget = options.burnIn ? options.srtOutput : (options.srtOutput || options.output);
    if (options.burnIn && options.output && subtitleExtension.test(options.output.trim())) {
      // Legacy callers passed the SRT path as `output` with burnIn; keep honoring that and put the video at a generated path.
      if (options.srtOutput) throw new Error('with burnIn:true, output is the burned video; it cannot be a .srt path when srtOutput is also set');
      srtTarget = options.output;
      videoTarget = undefined;
      warnings.push('output ending in .srt with burnIn:true is deprecated; pass the video path as output and the SRT path as srtOutput');
    }
    if (srtTarget && !subtitleExtension.test(srtTarget.trim())) {
      throw new Error(options.burnIn || options.srtOutput
        ? 'srtOutput must be a .srt subtitle path such as captions.srt'
        : 'captions output is the SRT file unless burnIn is true; use a .srt output, or set burnIn:true to write the burned video there');
    }
    let transcript: TranscriptData;
    let sourceVideo = options.video;
    try {
      const raw = JSON.parse(await this.files.readFile(input));
      transcript = this.transcripts.parseTranscript(raw.transcript || raw, true);
    } catch {
      const media = await this.validation.media(input, 'input', 'video');
      sourceVideo = sourceVideo || media.path;
      const generated = await this.transcripts.transcribe(media.path, { wordTimestamps: true });
      transcript = generated.transcript as TranscriptData;
    }
    const maxLines = Math.max(1, Math.min(4, Math.round(Number(options.maxLines || 2))));
    let maxChars = Math.max(12, Math.min(80, Math.round(Number(options.maxCharsPerLine || 42))));
    let media: Awaited<ReturnType<MediaValidationService['media']>> | undefined;
    let layout: CaptionLayout | undefined;
    if (options.burnIn) {
      if (!sourceVideo) throw new Error('burnIn requires video when input is a transcript JSON file');
      media = await this.validation.media(sourceVideo, 'video', 'video');
      const stream = media.probe.streams.find(item => item.type === 'video');
      layout = this.captionLayout(Number(stream?.width || 1920), Number(stream?.height || 1080), options.style || {});
      maxChars = Math.min(maxChars, layout.maxCharsPerLine);
    }
    const captionSegments = this.subtitles.build(transcript.segments, maxChars, maxLines);
    if (!captionSegments.length) throw new Error('No transcript segments were available for captions');
    const srt = await this.files.allocate('captions', 'srt', srtTarget, [], 0.1);
    const outputs = [srt];
    let videoOutput: string | undefined;
    try {
      await this.files.writeFile(srt, this.subtitles.toSrt(captionSegments));
      let verification: Record<string, unknown> = { captionSegments: captionSegments.length, durationCovered: captionSegments.at(-1)?.end, maxCharsPerLine: maxChars, maxLines, linesPerCaptionMax: Math.max(...captionSegments.map(caption => caption.text.split('\n').length)), srt };
      if (options.burnIn && media && layout) {
        videoOutput = await this.files.allocate('captions-burned', 'mp4', videoTarget, [media.path, srt]);
        outputs.unshift(videoOutput);
        const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
        const filterPath = srt.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/:/g, '\\:');
        const frameRate = Number(media.probe.streams.find(stream => stream.type === 'video')?.frameRate || 30);
        await this.runner.runFfmpeg(ffmpeg, ['-i', media.path, '-vf', `subtitles='${ filterPath }':force_style='${ layout.forceStyle }'`, '-map', '0:v:0', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-fps_mode', 'cfr', '-r', String(frameRate), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', videoOutput]);
        verification = { ...verification, burnIn: true, burnedVideo: videoOutput, fontPixels: layout.fontPixels, bottomMarginPixels: layout.marginPixels, video: (await this.results.output(videoOutput)).verification };
      }
      const srtStat = await this.files.stat(srt);
      return { ok: true, output: videoOutput || srt, outputs, verification: { ...verification, subtitleFileSize: srtStat.size }, warnings };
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
          if (item.type === 'lower_third') chain = this.lowerThird(item, Number(media.probe.streams.find(stream => stream.type === 'video')?.height || 1080), Number(media.probe.streams.find(stream => stream.type === 'video')?.width || 1920), enable);
          else if (item.type === 'end_card') {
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
      const faststart = await this.files.hasFaststart(target);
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

  /**
   * libass renders SRT on a 288-line script canvas (PlayResY), so every size here is
   * converted from output pixels to script units. WrapStyle=2 stops libass from
   * re-wrapping lines, which keeps SubtitleBuilder's maxLines the real limit.
   */
  captionLayout(width: number, height: number, style: Record<string, unknown>): CaptionLayout {
    const scriptHeight = 288;
    const scriptWidth = 384; // ffmpeg's default SRT script header uses PlayResX=384
    const toScript = (pixels: number) => Math.round(pixels * scriptHeight / height * 10) / 10;
    const requested = Number(style.size);
    const fontPixels = Math.round(Number.isFinite(requested) && requested > 0 ? Math.max(height * 0.025, Math.min(height * 0.1, requested)) : height * 0.05);
    const marginPixels = Math.round(height * 0.07);
    const sidePixels = Math.round(width * 0.06);
    const outlinePixels = Math.max(0, Math.min(8, Number(style.outline ?? Math.max(2, fontPixels / 18))));
    const font = String(style.font || 'DejaVu Sans').replace(/[,'\\:=]/g, '');
    const alignment = style.position === 'top' ? 8 : 2;
    const maxCharsPerLine = Math.max(12, Math.floor((width - 2 * sidePixels) / (fontPixels * 0.58)));
    const forceStyle = [
      `FontName=${ font }`, `FontSize=${ toScript(fontPixels) }`, `PrimaryColour=${ this.assColor(String(style.color || 'white')) }`,
      'OutlineColour=&H00000000', 'BackColour=&H80000000', 'BorderStyle=1', `Outline=${ toScript(outlinePixels) }`, `Shadow=${ toScript(Math.max(1, fontPixels / 27)) }`,
      `Alignment=${ alignment }`, `MarginV=${ toScript(marginPixels) }`, `MarginL=${ Math.round(sidePixels * scriptWidth / width) }`, `MarginR=${ Math.round(sidePixels * scriptWidth / width) }`, 'WrapStyle=2',
    ].join(',');
    return { forceStyle, fontPixels, marginPixels, maxCharsPerLine };
  }

  /** Upper-bound advance width of one glyph in em for DejaVu Sans (Bold), so fitted text never overruns. */
  private glyphEm(ch: string): number {
    const cp = ch.codePointAt(0) || 0;
    // Non-ASCII (accented Latin ligatures, symbols, CJK, emoji) and the widest ASCII letters reach up to ~1.17em.
    if ((cp >= 0x1C4 && cp <= 0x1CC) || (cp >= 0x1F1 && cp <= 0x1F3) || cp === 0x1F6) return 1.6;
    if (cp >= 0xC0 || 'WMmw@%'.includes(ch)) return 1.2;
    if (/[A-Z0-9#&+<=>^~]/.test(ch)) return 0.9;
    if (ch === ' ' || /[.,:;'|ijlI]/.test(ch)) return 0.45;
    return 0.72;
  }

  /**
   * Broadcast-style lower third: bottom-left inside the 90% title-safe area, name over
   * subtext on a translucent panel with an accent bar, sitting above the caption zone
   * (captions occupy roughly the bottom 20% of the frame).
   */
  private lowerThird(item: OverlayItem, height: number, width: number, enable: string): string {
    const style = item.style || {};
    const minSize = Math.max(12, Math.round(height * 0.025));
    const requestedSize = Math.max(height * 0.03, Math.min(height * 0.09, Number(style.size) || height * 0.055));
    // Shrink long text to fit the title-safe width (90% of frame), then ellipsize what still does not fit.
    const usable = width * 0.9;
    const name = [...(item.text || '')];
    const rawSub = [...(item.subtext?.trim() || '')];
    // Conservative per-glyph advances (em) for DejaVu Sans: wide/fullwidth glyphs count a full em or more.
    const em = (chars: string[]) => chars.reduce((sum, ch) => sum + this.glyphEm(ch), 0);
    const barAt = (size: number) => Math.max(4, size * 0.12);
    const widthAt = (size: number) => Math.max(em(name) * size, em(rawSub) * size * 0.62) + size * 0.9 + barAt(size);
    const nameSize = Math.round(Math.max(minSize, Math.min(requestedSize, requestedSize * usable / widthAt(requestedSize))));
    const subSize = Math.round(nameSize * 0.62);
    const pad = Math.round(nameSize * 0.45);
    const gap = Math.round(nameSize * 0.25);
    const room = usable - pad * 2 - barAt(nameSize);
    const fit = (chars: string[], size: number) => {
      if (em(chars) * size <= room) return chars.join('');
      const budget = room - this.glyphEm('…') * size;
      const kept: string[] = [];
      let used = 0;
      for (const ch of chars) {
        const w = this.glyphEm(ch) * size;
        if (used + w > budget) break;
        kept.push(ch);
        used += w;
      }
      return `${ kept.join('').trimEnd() }…`;
    };
    const nameText = fit(name, nameSize);
    const subtext = rawSub.length ? fit(rawSub, subSize) : undefined;
    const panelHeight = pad * 2 + nameSize + (subtext ? gap + subSize : 0);
    const bottom = Math.round(height * 0.76);
    const top = bottom - panelHeight;
    const left = Math.round(width * 0.05);
    const bar = Math.max(4, Math.round(nameSize * 0.12));
    const estimate = Math.max(em([...nameText]) * nameSize, em([...(subtext || '')]) * subSize);
    const panelWidth = Math.round(Math.min(width * 0.9, estimate + pad * 2 + bar));
    const color = this.filterText(String(style.color || 'white'));
    const accent = this.filterText(String(style.accent || '0x3B82F6'));
    const bold = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
    const regular = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
    const textX = left + bar + pad;
    const parts = [
      `drawbox=x=${ left }:y=${ top }:w=${ panelWidth }:h=${ panelHeight }:color=black@0.6:t=fill:${ enable }`,
      `drawbox=x=${ left }:y=${ top }:w=${ bar }:h=${ panelHeight }:color=${ accent }@1:t=fill:${ enable }`,
      `drawtext=fontfile=${ bold }:text='${ this.filterText(nameText) }':x=${ textX }:y=${ top + pad }:fontsize=${ nameSize }:fontcolor=${ color }:${ enable }`,
    ];
    if (subtext) parts.push(`drawtext=fontfile=${ regular }:text='${ this.filterText(subtext) }':x=${ textX }:y=${ top + pad + nameSize + gap }:fontsize=${ subSize }:fontcolor=${ color }@0.85:${ enable }`);
    return parts.join(',');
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

  private diskError(error: unknown, output: string): Error {
    const message = error instanceof Error ? error.message : String(error);
    return /No space left on device|ENOSPC|disk full/i.test(message) ? new Error(`disk full at ${ output }`) : (error instanceof Error ? error : new Error(message));
  }
}

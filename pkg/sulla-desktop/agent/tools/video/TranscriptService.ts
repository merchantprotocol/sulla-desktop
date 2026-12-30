// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MediaOutputService } from './MediaOutputService';
import { MediaProcessRunner } from './MediaProcessRunner';
import { MediaToolchain } from './MediaToolchain';
import { MediaValidationService } from './MediaValidationService';

export interface TranscriptWord { start: number; end: number; text: string }
export interface TranscriptSegment { start: number; end: number; text: string; words?: TranscriptWord[] }
export interface TranscriptData { language: string; duration: number; segments: TranscriptSegment[]; model: string }

export class TranscriptService {
  constructor(
    private readonly toolchain = new MediaToolchain(),
    private readonly runner = new MediaProcessRunner(),
    private readonly outputs = new MediaOutputService(),
    private readonly validation = new MediaValidationService(),
  ) {}

  async transcribe(input: string, options: { language?: string; wordTimestamps?: boolean; output?: string; allowInProgress?: boolean } = {}): Promise<Record<string, unknown>> {
    const media = await this.validation.media(input, 'input', undefined, options.allowInProgress);
    const ffmpeg = await this.toolchain.requireBinary('ffmpeg');
    const whisper = await this.toolchain.requireBinary('whisper-cli');
    const model = await this.toolchain.requireModel('ggml-base.en.bin');
    const target = await this.outputs.allocate('transcribe', 'json', options.output, [media.path], 3);
    const prefix = target.toLowerCase().endsWith('.json') ? target.slice(0, -5) : target;
    const wav = `${ prefix }.16k-mono.wav`;
    const json = target.toLowerCase().endsWith('.json') ? target : `${ prefix }.json`;
    const txt = `${ prefix }.txt`;
    const srt = `${ prefix }.srt`;
    try {
      await this.runner.runFfmpeg(ffmpeg, ['-i', media.path, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav]);
      const args = ['-m', model, '-f', wav, '-oj', '-ojf', '-of', prefix];
      if (options.language) args.push('-l', options.language);
      await this.runner.run(whisper, args, { timeoutMs: 15 * 60_000, inactivityMs: 180_000 });
      const raw = JSON.parse(await readFile(json, 'utf8'));
      const duration = await this.wavDuration(wav);
      const segments = this.normalizeSegments(raw, options.wordTimestamps !== false);
      const data: TranscriptData = { language: options.language || 'en', duration, segments, model: path.basename(model) };
      await writeFile(json, `${ JSON.stringify(data, null, 2) }\n`, 'utf8');
      await writeFile(txt, segments.map(segment => segment.text).join(' ').trim() + '\n', 'utf8');
      await writeFile(srt, this.toSrt(segments), 'utf8');
      return { ok: true, transcript: data, outputs: [json, txt, srt], verification: { segmentCount: segments.length, durationCovered: segments.length ? segments[segments.length - 1].end : 0, model: data.model }, warnings: [] };
    } catch (error) {
      await this.outputs.cleanup([json, txt, srt]);
      if (/No space left on device|ENOSPC|disk full/i.test(error instanceof Error ? error.message : String(error))) throw new Error(`disk full at ${ target }`);
      throw error;
    } finally {
      await this.outputs.cleanup([wav]);
    }
  }

  parseTranscript(raw: any, wordTimestamps = true): TranscriptData {
    if (raw?.segments && Array.isArray(raw.segments)) {
      return { language: String(raw.language || 'en'), duration: Number(raw.duration || raw.segments.at(-1)?.end || 0), model: String(raw.model || 'unknown'), segments: this.normalizeSegments(raw, wordTimestamps) };
    }
    return { language: String(raw?.language || 'en'), duration: Number(raw?.duration || 0), model: String(raw?.model || 'unknown'), segments: this.normalizeSegments(raw, wordTimestamps) };
  }

  toSrt(segments: TranscriptSegment[]): string {
    return segments.map((segment, index) => `${ index + 1 }\n${ this.time(segment.start) } --> ${ this.time(segment.end) }\n${ segment.text.trim() }\n`).join('\n');
  }

  private normalizeSegments(raw: any, includeWords: boolean): TranscriptSegment[] {
    const source = Array.isArray(raw) ? raw : raw?.segments || raw?.transcription || [];
    return source.map((segment: any) => {
      const startValue = segment.start ?? segment.offsets?.from ?? segment.timestamps?.from;
      const endValue = segment.end ?? segment.offsets?.to ?? segment.timestamps?.to;
      const start = this.timeValue(startValue, segment.start === undefined && typeof startValue === 'number');
      const end = Math.max(start, this.timeValue(endValue, segment.end === undefined && typeof endValue === 'number'));
      const words = includeWords && Array.isArray(segment.tokens)
        ? segment.tokens.map((token: any) => {
          const from = token.start ?? token.offsets?.from ?? token.timestamps?.from;
          const to = token.end ?? token.offsets?.to ?? token.timestamps?.to;
          return { start: this.timeValue(from, token.start === undefined && typeof from === 'number'), end: this.timeValue(to, token.end === undefined && typeof to === 'number'), text: String(token.text || '').trim() };
        }).filter((word: TranscriptWord) => word.text)
        : undefined;
      return { start, end, text: String(segment.text || '').trim(), ...(words?.length ? { words } : {}) };
    }).filter((segment: TranscriptSegment) => segment.text && Number.isFinite(segment.start) && Number.isFinite(segment.end));
  }

  private timeValue(value: unknown, milliseconds = false): number {
    if (typeof value === 'number') return milliseconds ? value / 1000 : value;
    const text = String(value ?? '0');
    if (/^\d+$/.test(text)) return milliseconds ? Number(text) / 1000 : Number(text);
    const match = /(?:(\d+):)?(\d{2}):(\d{2})[,.](\d{1,3})/.exec(text);
    if (!match) return Number(text) || 0;
    return Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(`0.${ match[4] }`);
  }

  private time(seconds: number): string {
    const milliseconds = Math.max(0, Math.round(seconds * 1000));
    const hours = Math.floor(milliseconds / 3_600_000);
    const minutes = Math.floor(milliseconds % 3_600_000 / 60_000);
    const secs = Math.floor(milliseconds % 60_000 / 1000);
    return `${ String(hours).padStart(2, '0') }:${ String(minutes).padStart(2, '0') }:${ String(secs).padStart(2, '0') },${ String(milliseconds % 1000).padStart(3, '0') }`;
  }

  private async wavDuration(wav: string): Promise<number> {
    const bytes = await readFile(wav);
    const dataSize = bytes.readUInt32LE(40);
    const sampleRate = bytes.readUInt32LE(24);
    const blockAlign = bytes.readUInt16LE(32);
    return sampleRate && blockAlign ? dataSize / (sampleRate * blockAlign) : 0;
  }
}

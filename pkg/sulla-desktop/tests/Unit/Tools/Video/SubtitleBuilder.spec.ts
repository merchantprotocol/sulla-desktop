// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { SubtitleBuilder } from '../../../../tools/video/SubtitleBuilder';
import { TranscriptService } from '../../../../tools/video/TranscriptService';

describe('SRT building', () => {
  // Story: Captions come out as valid SRT with correct timestamps and line limits
  // Asked: 2026-12-29 · Source: Product Owner brief S3 (srt building)
  // Catches: wrong timestamp format/rounding, overlong lines, captions that don't cover the spoken span
  it('splits long text into bounded lines covering the original span, rendered as SRT', () => {
    const builder = new SubtitleBuilder();
    const text = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen';
    const captions = builder.build([{ start: 3661.5, end: 3671.5, text }], 20, 2);
    expect(captions.length).toBeGreaterThan(1);
    for (const c of captions) for (const line of c.text.split('\n')) expect(line.length).toBeLessThanOrEqual(20);
    expect(captions[0].start).toBe(3661.5);
    expect(captions.at(-1)!.end).toBe(3671.5);
    expect(captions.map(c => c.text).join(' ').replace(/\n/g, ' ')).toBe(text);
    const srt = builder.toSrt(captions);
    expect(srt.startsWith('1\n01:01:01,500 --> ')).toBe(true);
    expect(srt).toContain('\n\n2\n');
  });

  // Catches: emoji / non-ASCII speech being dropped or mangled in caption text
  it('keeps emoji and spaces in caption text', () => {
    const srt = new SubtitleBuilder().toSrt(new SubtitleBuilder().build([{ start: 0, end: 1.2345, text: 'héllo 🎥 wörld' }]));
    expect(srt).toBe('1\n00:00:00,000 --> 00:00:01,235\nhéllo 🎥 wörld\n');
  });

  // Story: Transcripts convert to SRT, accepting whisper.cpp's JSON shapes
  // Asked: 2026-12-29 · Source: Product Owner brief S3 (TranscriptService SRT)
  // Catches: whisper millisecond offsets read as seconds, or empty segments emitted
  it('parses whisper.cpp offsets (ms) and timestamp strings into SRT', () => {
    const svc = new TranscriptService();
    const data = svc.parseTranscript({ transcription: [
      { offsets: { from: 1500, to: 4200 }, text: ' Hello there ' },
      { timestamps: { from: '00:00:04,200', to: '00:00:05,000' }, text: 'again' },
      { offsets: { from: 5000, to: 6000 }, text: '   ' },
    ] });
    expect(data.segments.map(s => [s.start, s.end, s.text])).toEqual([[1.5, 4.2, 'Hello there'], [4.2, 5, 'again']]);
    expect(svc.toSrt(data.segments)).toBe('1\n00:00:01,500 --> 00:00:04,200\nHello there\n\n2\n00:00:04,200 --> 00:00:05,000\nagain\n');
  });
});

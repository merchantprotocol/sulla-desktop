// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { TranscriptSegment } from './TranscriptService';

export interface CaptionSegment { start: number; end: number; text: string }

export class SubtitleBuilder {
  build(segments: TranscriptSegment[], maxCharsPerLine = 42, maxLines = 2): CaptionSegment[] {
    const charLimit = Math.max(12, Math.min(80, Math.round(maxCharsPerLine)));
    const lineLimit = Math.max(1, Math.min(4, Math.round(maxLines)));
    const captions: CaptionSegment[] = [];
    for (const segment of segments) {
      const words = segment.text.trim().split(/\s+/).filter(Boolean);
      const groups: string[] = [];
      let lines: string[] = [];
      let line = '';
      for (const word of words) {
        if (line && line.length + word.length + 1 > charLimit) {
          lines.push(line);
          line = '';
          if (lines.length === lineLimit) {
            groups.push(lines.join('\n'));
            lines = [];
          }
        }
        line = line ? `${ line } ${ word }` : word;
      }
      if (line) lines.push(line);
      if (lines.length) groups.push(lines.join('\n'));
      const totalChars = groups.reduce((sum, text) => sum + text.replace(/\n/g, '').length, 0) || 1;
      const segmentDuration = Math.max(0, segment.end - segment.start);
      let consumed = 0;
      for (let index = 0; index < groups.length; index += 1) {
        const text = groups[index];
        const start = segment.start + segmentDuration * consumed / totalChars;
        consumed += text.replace(/\n/g, '').length;
        const end = index === groups.length - 1 ? segment.end : segment.start + segmentDuration * consumed / totalChars;
        captions.push({ start, end, text });
      }
    }
    return captions;
  }

  toSrt(captions: CaptionSegment[]): string {
    return captions.map((caption, index) => `${ index + 1 }\n${ this.time(caption.start) } --> ${ this.time(caption.end) }\n${ caption.text }\n`).join('\n');
  }

  private time(seconds: number): string {
    const ms = Math.max(0, Math.round(seconds * 1000));
    const hours = Math.floor(ms / 3_600_000);
    const minutes = Math.floor(ms % 3_600_000 / 60_000);
    const secs = Math.floor(ms % 60_000 / 1000);
    return `${ String(hours).padStart(2, '0') }:${ String(minutes).padStart(2, '0') }:${ String(secs).padStart(2, '0') },${ String(ms % 1000).padStart(3, '0') }`;
  }
}

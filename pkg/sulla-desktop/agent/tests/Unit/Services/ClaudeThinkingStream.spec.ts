// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { ClaudeThinkingStream } from '../../../languagemodels/ClaudeThinkingStream';

describe('ClaudeThinkingStream', () => {
  it('emits every native thinking character in bounded chunks at block end', () => {
    // risk: long Claude thinking text is clipped or its throttled tail is lost in Detailed.
    const fullText = [
      Array.from({ length: 900 }, (_, index) => `thought-word-${index}`).join(' '),
      '| Check | Count |\n| --- | ---: |\n| retained | 9 |',
      '```ts\nconst marker = "THINKING_TAIL";\n```',
      'The final unpunctuated thought tail',
    ].join('\n\n');
    const emitted: string[] = [];
    const stream = new ClaudeThinkingStream(text => emitted.push(text), 1200, 220, () => 1000);

    stream.append(fullText);
    stream.finishBlock();

    expect(emitted.length).toBeGreaterThan(1);
    expect(emitted.every(chunk => chunk.length <= 220)).toBe(true);
    expect(emitted.join('')).toBe(fullText);
    expect(emitted.join('')).toContain('THINKING_TAIL');
  });
});

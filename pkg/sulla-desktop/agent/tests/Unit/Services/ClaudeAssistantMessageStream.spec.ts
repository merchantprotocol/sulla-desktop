// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { ClaudeAssistantMessageStream } from '../../../languagemodels/ClaudeAssistantMessageStream';

describe('ClaudeAssistantMessageStream', () => {
  it('projects full ordered text blocks around tool_use when the stream has no text deltas', () => {
    // risk: text-before-tool_use is dropped, leaving only a truncated Thought paraphrase in Detailed.
    const boundaries: number[] = [];
    const stream = new ClaudeAssistantMessageStream({ onMessageBoundary: () => boundaries.push(boundaries.length + 1) });
    const markdown = [
      `Found it: **Standard** is the Brief / Standard / Detailed toggle. ${ Array.from({ length: 2200 }, (_, index) => `retained-${ index }`).join(' ') }`,
      '| View | Includes |\n| --- | --- |\n| Standard | mid-turn assistant text |',
      '```ts\nconst marker = "FULL_MARKDOWN";\n```',
      '1. The first item',
      '> Keep the exact quote',
    ].join('\n\n');
    const blocks = [
      { type: 'text', text: markdown },
      { type: 'tool_use', name: 'Read', id: 'tool-1', input: { file_path: 'fixture.ts' } },
      { type: 'text', text: 'The post-tool paragraph.' },
    ];

    stream.onStreamEvent('message_start');
    const projected = stream.projectAssistantBlocks(blocks);
    stream.finish();

    expect(projected).toEqual(blocks);
    expect(projected.map(block => block.type)).toEqual(['text', 'tool_use', 'text']);
    const projectedText = projected.flatMap(block => block.type === 'text' ? [block.text] : []);
    expect(projectedText).toEqual([markdown, 'The post-tool paragraph.']);
    expect(projectedText[0]).toContain('retained-2199');
    expect(boundaries).toHaveLength(1);
  });

  it('does not duplicate streamed deltas and recovers an unstreamed text suffix', () => {
    // risk: reconciling Claude's stream and complete message duplicates or truncates visible text.
    const stream = new ClaudeAssistantMessageStream({});
    stream.onStreamEvent('message_start');
    stream.noteText(0, 'A complete block');
    expect(stream.projectAssistantBlocks([
      { type: 'text', text: 'A complete block' },
      { type: 'tool_use', name: 'Bash' },
    ])).toEqual([{ type: 'tool_use', name: 'Bash' }]);

    stream.onStreamEvent('message_start');
    stream.noteText(0, 'Partial');
    expect(stream.projectAssistantBlocks([
      { type: 'text', text: 'Partial block tail' },
    ])).toEqual([{ type: 'text', text: ' block tail' }]);

    stream.onStreamEvent('message_start');
    stream.noteText(0, 'A partial version with mismatched contents');
    expect(stream.projectAssistantBlocks([
      { type: 'text', text: 'The canonical assistant text must still be retained.' },
    ])).toEqual([{ type: 'text', text: 'The canonical assistant text must still be retained.' }]);
  });

  it('reconciles unindexed deltas without dropping later text blocks around tool_use', () => {
    // risk: an unindexed text_delta suppresses fallback text from a different block after the tool.
    const stream = new ClaudeAssistantMessageStream({});
    const first = 'The streamed text begins with the canonical assistant words.';
    const streamedPrefix = 'The streamed text begins';
    const afterTool = 'The complete post-tool assistant paragraph.';
    stream.onStreamEvent('message_start');
    stream.noteText(undefined, streamedPrefix);

    expect(stream.projectAssistantBlocks([
      { type: 'text', text: first },
      { type: 'tool_use', name: 'Read', id: 'tool-1' },
      { type: 'text', text: afterTool },
    ])).toEqual([
      { type: 'text', text: first.slice(streamedPrefix.length) },
      { type: 'tool_use', name: 'Read', id: 'tool-1' },
      { type: 'text', text: afterTool },
    ]);
  });
});

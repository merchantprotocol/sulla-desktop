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

  it('reconciles per-block assistant events by streamed order after thinking-only events', () => {
    // risk: Claude emits thinking at API index 0 and then text as its own assistant event at array index 0.
    const stream = new ClaudeAssistantMessageStream({});
    stream.onStreamEvent('message_start');
    stream.noteText(1, 'Checking the repo now.');

    expect(stream.projectAssistantBlocks([{ type: 'thinking', thinking: 'I will check the repo.' }])).toEqual([]);
    expect(stream.projectAssistantBlocks([{ type: 'text', text: 'Checking the repo now.' }])).toEqual([]);
  });

  it('consumes batched text blocks in API-index order, ignoring thinking and tool positions', () => {
    // risk: array positions in a batched message are not the API content-block indexes carried by streamed deltas.
    const stream = new ClaudeAssistantMessageStream({});
    stream.onStreamEvent('message_start');
    stream.noteText(1, 'Before the tool.');
    stream.noteText(3, 'After the tool.');

    expect(stream.projectAssistantBlocks([
      { type: 'thinking', thinking: 'Reasoning.' },
      { type: 'text', text: 'Before the tool.' },
      { type: 'tool_use', name: 'Read', id: 'tool-1' },
      { type: 'text', text: 'After the tool.' },
    ])).toEqual([{ type: 'tool_use', name: 'Read', id: 'tool-1' }]);
  });

  it('keeps the streamed-text cursor through text-thinking-text and tool-only events', () => {
    // risk: projecting a thinking/tool event resets alignment and re-sends the next narration block.
    const stream = new ClaudeAssistantMessageStream({});
    stream.onStreamEvent('message_start');
    stream.noteText(0, 'First paragraph.');
    stream.noteText(2, 'Second paragraph.');

    expect(stream.projectAssistantBlocks([{ type: 'text', text: 'First paragraph.' }])).toEqual([]);
    expect(stream.projectAssistantBlocks([{ type: 'thinking', thinking: 'Between paragraphs.' }])).toEqual([]);
    expect(stream.projectAssistantBlocks([{ type: 'tool_use', name: 'Bash', id: 'tool-1' }])).toEqual([
      { type: 'tool_use', name: 'Bash', id: 'tool-1' },
    ]);
    expect(stream.projectAssistantBlocks([{ type: 'text', text: 'Second paragraph.' }])).toEqual([]);
  });

  it('sends only an unstreamed suffix and preserves canonical text on divergence', () => {
    // risk: the fix must keep the existing partial-stream and canonical-fallback rules.
    const stream = new ClaudeAssistantMessageStream({});
    stream.onStreamEvent('message_start');
    stream.noteText(1, 'Partial');
    expect(stream.projectAssistantBlocks([{ type: 'text', text: 'Partial block tail' }])).toEqual([
      { type: 'text', text: ' block tail' },
    ]);

    stream.onStreamEvent('message_start');
    stream.noteText(1, 'A partial version with mismatched contents');
    expect(stream.projectAssistantBlocks([{ type: 'text', text: 'The canonical assistant text must still be retained.' }])).toEqual([
      { type: 'text', text: 'The canonical assistant text must still be retained.' },
    ]);
  });

  it('resets indexed reconciliation only when the next API message starts', () => {
    // risk: a completed message must not suppress an identical canonical block in the next API message.
    const stream = new ClaudeAssistantMessageStream({});
    stream.onStreamEvent('message_start');
    stream.noteText(1, 'First message.');
    expect(stream.projectAssistantBlocks([{ type: 'text', text: 'First message.' }])).toEqual([]);

    stream.onStreamEvent('message_start');
    expect(stream.projectAssistantBlocks([{ type: 'text', text: 'Second message.' }])).toEqual([
      { type: 'text', text: 'Second message.' },
    ]);
  });

  it('reconciles per-block text after a thinking-only assistant event', () => {
    // risk: a per-block assistant event resets/misindexes the streamed text, echoing it a second time.
    const stream = new ClaudeAssistantMessageStream({});
    const text = 'Checking the repo now.';

    stream.onStreamEvent('message_start');
    expect(stream.projectAssistantBlocks([{ type: 'thinking', thinking: 'Let me check the repo.' }])).toEqual([]);
    stream.noteText(1, text);

    expect(stream.projectAssistantBlocks([{ type: 'text', text }])).toEqual([]);
  });

  it('reconciles a batched thinking-plus-text message by text-block order', () => {
    // risk: the canonical message indexes are API block positions, not text-only positions.
    const stream = new ClaudeAssistantMessageStream({});
    const text = 'Checking the repo now.';

    stream.onStreamEvent('message_start');
    stream.noteText(1, text);
    expect(stream.projectAssistantBlocks([
      { type: 'thinking', thinking: 'Let me check the repo.' },
      { type: 'text', text },
    ])).toEqual([]);
  });

  it('consumes text blocks in API order across thinking and tool-use blocks', () => {
    // risk: whole-message content positions drift from API indexes when non-text blocks intervene.
    const stream = new ClaudeAssistantMessageStream({});
    const first = 'First paragraph.';
    const second = 'After the tool.';

    stream.onStreamEvent('message_start');
    stream.noteText(0, first);
    expect(stream.projectAssistantBlocks([{ type: 'text', text: first }])).toEqual([]);
    expect(stream.projectAssistantBlocks([{ type: 'thinking', thinking: 'Reasoning.' }])).toEqual([]);
    stream.noteText(2, second);
    expect(stream.projectAssistantBlocks([
      { type: 'tool_use', name: 'Read', id: 'tool-1' },
      { type: 'text', text: second },
    ])).toEqual([{ type: 'tool_use', name: 'Read', id: 'tool-1' }]);
  });

  it('keeps the streamed-prefix suffix and canonical text when the blocks diverge', () => {
    // risk: deduplication either repeats a streamed prefix or drops a divergent canonical reply.
    const stream = new ClaudeAssistantMessageStream({});
    stream.onStreamEvent('message_start');
    stream.noteText(1, 'Already streamed');
    expect(stream.projectAssistantBlocks([
      { type: 'text', text: 'Already streamed, plus the rest.' },
    ])).toEqual([{ type: 'text', text: ', plus the rest.' }]);

    stream.onStreamEvent('message_start');
    stream.noteText(1, 'A different streamed paragraph.');
    expect(stream.projectAssistantBlocks([
      { type: 'text', text: 'The canonical paragraph is retained.' },
    ])).toEqual([{ type: 'text', text: 'The canonical paragraph is retained.' }]);
  });

  it('resets the ordered streamed-block cursor at each API message_start', () => {
    // risk: a new message's same API index is treated as the already-consumed block from its predecessor.
    const stream = new ClaudeAssistantMessageStream({});
    stream.onStreamEvent('message_start');
    stream.noteText(0, 'First API message.');
    expect(stream.projectAssistantBlocks([{ type: 'text', text: 'First API message.' }])).toEqual([]);

    stream.onStreamEvent('message_start');
    stream.noteText(0, 'Second API message.');
    expect(stream.projectAssistantBlocks([{ type: 'text', text: 'Second API message.' }])).toEqual([]);
  });

});

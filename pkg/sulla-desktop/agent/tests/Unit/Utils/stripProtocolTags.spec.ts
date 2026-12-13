// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import {
  isOverheardProtocolTurn,
  stripProtocolTags,
  stripProtocolTagsForUi,
  stripProtocolTagsStreaming,
} from '@pkg/agent/utils/stripProtocolTags';

describe('stripProtocolTags code-span protection', () => {
  it('preserves inline code spans mentioning protocol tags in final and streaming outputs (T1-8)', () => {
    // risk: assistant replies documenting protocol tags inside backticks were truncated mid-sentence.
    const prose = 'We handle `<AGENT_CONTINUE>`, `<STATUS_REPORT>`, `<overheard>`, `<AGENT_DONE>`, `<AGENT_BLOCKED>`, `<ABORT_WORKFLOW>`, `<speak>`, and `<citations>` safely, including paired `<AGENT_DONE>example</AGENT_DONE>` tags.';

    expect(stripProtocolTags(prose)).toBe(prose);
    expect(stripProtocolTagsForUi(prose)).toBe(prose);
    expect(stripProtocolTagsStreaming(prose)).toBe(prose);
  });

  it('streams inline code spans chunk by chunk without truncation or flicker, while stripping trailing real wrapper (T1-8, T1-10)', () => {
    // risk: partial streaming chunks like "We check `<AGENT_CONTINUE" triggered PARTIAL_WRAPPER_START_RE truncation.
    const visible = 'We check `<AGENT_CONTINUE>` and `<STATUS_REPORT>` before stopping.';
    const full = `${ visible }\n\n<AGENT_DONE>\nAll checks passed.\n</AGENT_DONE>`;

    for (let len = 1; len <= visible.length; len++) {
      const chunk = full.slice(0, len);
      expect(stripProtocolTagsStreaming(chunk)).toBe(chunk.trim());
    }

    // Partial trailing wrapper outside code spans is held back cleanly without altering earlier code spans.
    expect(stripProtocolTagsStreaming(`${ visible }\n\n<AGENT_DO`)).toBe(visible);
    expect(stripProtocolTagsStreaming(`${ visible }\n\n<AGENT_DONE>\nAll checks`)).toBe(visible);
    expect(stripProtocolTagsStreaming(full)).toBe(visible);
    expect(stripProtocolTagsForUi(full)).toBe(visible);
  });

  it('preserves triple-backtick and tilde fenced code blocks containing protocol tags across partial chunks and final output (T1-9)', () => {
    // risk: fenced code examples containing wrapper tags were truncated or stripped during streaming and final rendering.
    const backtickFenced = [
      'Example wrapper:',
      '```xml',
      '<AGENT_CONTINUE>',
      '<STATUS_REPORT>Waiting on build</STATUS_REPORT>',
      '</AGENT_CONTINUE>',
      '```',
      'And prose after the fence.',
    ].join('\n');

    // Partial streaming inside the unclosed fenced code block must not truncate.
    const partialFence = backtickFenced.split('```').slice(0, 2).join('```').slice(0, -10);
    expect(stripProtocolTagsStreaming(partialFence)).toBe(partialFence.trim());

    expect(stripProtocolTags(backtickFenced)).toBe(backtickFenced);
    expect(stripProtocolTagsForUi(backtickFenced)).toBe(backtickFenced);
    expect(stripProtocolTagsStreaming(backtickFenced)).toBe(backtickFenced);

    const tildeFenced = [
      'Tilde fence:',
      '   ~~~~xml',
      '<AGENT_BLOCKED>',
      '<BLOCKER_REASON>Need token</BLOCKER_REASON>',
      '~~~',
      '</AGENT_BLOCKED>',
      '   ~~~~   ',
      'After tilde fence.',
    ].join('\n');

    expect(stripProtocolTags(tildeFenced)).toBe(tildeFenced);
    expect(stripProtocolTagsForUi(tildeFenced)).toBe(tildeFenced);
    expect(stripProtocolTagsStreaming(`${ tildeFenced }\n\n<AGENT_DONE>\nDone\n</AGENT_DONE>`)).toBe(tildeFenced);
  });

  it('supports multi-backtick inline code spans and backtick-containing line-start spans without misparsing as unclosed fences', () => {
    // risk: CommonMark forbids backticks in backtick fence info strings; ```<AGENT_DONE>``` on one line is an inline span, not an unclosed fence.
    const multi = 'Use `` `<AGENT_DONE>` `` and ```<AGENT_CONTINUE>``` inline.';
    const lineStartInline = '```<AGENT_DONE>```\n\n<AGENT_DONE>\nReal trailing wrapper\n</AGENT_DONE>';

    expect(stripProtocolTagsStreaming(`${ multi }\n\n<AGENT_DONE>\nDone\n</AGENT_DONE>`)).toBe(multi);
    expect(stripProtocolTagsForUi(`${ multi }\n\n<AGENT_DONE>\nDone\n</AGENT_DONE>`)).toBe(multi);
    expect(stripProtocolTagsStreaming(lineStartInline)).toBe('```<AGENT_DONE>```');
    expect(stripProtocolTagsForUi(lineStartInline)).toBe('```<AGENT_DONE>```');
  });

  it('still strips real unquoted protocol wrappers outside code regions (T1-10)', () => {
    // risk: code-span protection must never allow real control wrappers to leak into visible text.
    const cases = [
      { input: 'Visible reply.\n\n<AGENT_DONE>\nCompleted.\n</AGENT_DONE>', expected: 'Visible reply.' },
      { input: 'Blocked reply.\n\n<AGENT_BLOCKED><BLOCKER_REASON>Need key</BLOCKER_REASON></AGENT_BLOCKED>', expected: 'Blocked reply.' },
      { input: 'Working.\n\n<AGENT_CONTINUE><STATUS_REPORT>Next step</STATUS_REPORT></AGENT_CONTINUE>', expected: 'Working.' },
      { input: '<overheard>private note</overheard><AGENT_DONE></AGENT_DONE>', expected: '' },
      { input: 'Cited answer.\n\n<citations><source num="1" title="Doc" origin="repo" /></citations>', expected: 'Cited answer.' },
      { input: 'Spoken.\n<speak>voice</speak>\n<ABORT_WORKFLOW>stop</ABORT_WORKFLOW>', expected: 'Spoken.' },
    ];

    for (const { input, expected } of cases) {
      expect(stripProtocolTagsStreaming(input)).toBe(expected);
      expect(stripProtocolTagsForUi(input)).toBe(expected);
    }

    expect(stripProtocolTagsStreaming('Visible reply.\n\n<over')).toBe('Visible reply.');
    expect(stripProtocolTagsStreaming('Visible reply.\n\n<citations><source')).toBe('Visible reply.');
  });

  it('does not let a stray backtick on an earlier line hide a real trailing protocol wrapper (T1-10)', () => {
    // risk: an unclosed stray backtick on line 1 must not treat the rest of the reply as a code span.
    const strayPlain = 'Here is a stray ` on line one.\n\n<AGENT_DONE>\nFinished cleanly.\n</AGENT_DONE>';
    const strayWithCodeInWrapper = 'Here is a stray ` on line one.\n\n<AGENT_DONE>\nFixed `foo` cleanly.\n</AGENT_DONE>';
    const strayPartial = 'Here is a stray ` on line one.\n\n<AGENT_DONE>\nStill streaming';

    expect(stripProtocolTagsStreaming(strayPlain)).toBe('Here is a stray ` on line one.');
    expect(stripProtocolTagsForUi(strayPlain)).toBe('Here is a stray ` on line one.');
    expect(stripProtocolTagsStreaming(strayWithCodeInWrapper)).toBe('Here is a stray ` on line one.');
    expect(stripProtocolTagsForUi(strayWithCodeInWrapper)).toBe('Here is a stray ` on line one.');
    expect(stripProtocolTagsStreaming(strayPartial)).toBe('Here is a stray ` on line one.');
  });

  it('is immune to placeholder sentinel collisions in arbitrary user text', () => {
    // risk: static placeholder tokens could be corrupted or expanded if user text contains them literally.
    const adversarial = 'Literal \u0000SULLA_CODE_0\u0000 and \u0000A2A0\u0000 with `<AGENT_DONE>` intact.\n\n<AGENT_DONE>\nstrip me\n</AGENT_DONE>';
    const expected = 'Literal \u0000SULLA_CODE_0\u0000 and \u0000A2A0\u0000 with `<AGENT_DONE>` intact.';

    expect(stripProtocolTagsStreaming(adversarial)).toBe(expected);
    expect(stripProtocolTagsForUi(adversarial)).toBe(expected);
  });

  it('preserves leading formatted AGENT_DONE replies and A2A markers alongside code spans', () => {
    // risk: existing formatted-done unwrapping and durable A2A markers must keep working unchanged.
    const marker = '⟦SULLA_A2A:eyJ0byI6ImFnZW50IiwiYm9keSI6ImhpIn0⟧';
    const formatted = `<AGENT_DONE>\n**Summary** documents \`<AGENT_CONTINUE>\`.\n\n**Next** keeps ${ marker }.\n</AGENT_DONE>`;
    const expected = `**Summary** documents \`<AGENT_CONTINUE>\`.\n\n**Next** keeps ${ marker }.`;

    expect(stripProtocolTagsStreaming(formatted)).toBe(expected);
    expect(stripProtocolTagsForUi(formatted)).toBe(expected);
    expect(isOverheardProtocolTurn('We mention `<overheard>` in docs.')).toBe(false);
    expect(isOverheardProtocolTurn('<overheard>private</overheard>')).toBe(true);
  });
});

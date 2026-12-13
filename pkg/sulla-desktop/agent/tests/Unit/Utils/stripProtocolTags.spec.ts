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

    // Partial streaming inside an unclosed fenced code block holds back at the protocol wrapper
    // without leaking or shrinking, then releases the full fence verbatim once closed.
    const partialFence = backtickFenced.split('```').slice(0, 2).join('```').slice(0, -10);
    expect(stripProtocolTagsStreaming(partialFence)).toBe('Example wrapper:\n```xml');

    // Normal partial code fences without protocol wrappers still stream immediately.
    const normalPartialFence = 'Example:\n```ts\nconst x = 1;';
    expect(stripProtocolTagsStreaming(normalPartialFence)).toBe(normalPartialFence);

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

  it('does not let a stray backtick without a blank line pair with backticks inside a trailing wrapper', () => {
    // risk: a stray backtick in prose before \n<AGENT_DONE> paired with inline backticks inside the wrapper, leaking the control block.
    const input = 'Press the ` key to open.\n<AGENT_DONE>\nRan `ls` fine\nNeeds user input: no\n</AGENT_DONE>';

    expect(stripProtocolTags(input)).toBe('Press the ` key to open.\n');
    expect(stripProtocolTagsForUi(input)).toBe('Press the ` key to open.');
    expect(stripProtocolTagsStreaming(input)).toBe('Press the ` key to open.');
  });

  it('strips real trailing protocol wrappers after an unclosed fenced code block and unwraps formatted AGENT_DONE containing an unclosed fence', () => {
    // risk: an unclosed code fence extended protection to EOF, leaking real trailing wrappers or breaking leading formatted AGENT_DONE unwrapping.
    const reproA = 'Here:\n```js\nconst a = 1;\n\nDone.\n\n<AGENT_DONE>\nSummary\nNeeds user input: no\n</AGENT_DONE>';

    expect(stripProtocolTags(reproA)).toBe('Here:\n```js\nconst a = 1;\n\nDone.\n\n');
    expect(stripProtocolTagsForUi(reproA)).toBe('Here:\n```js\nconst a = 1;\n\nDone.');
    expect(stripProtocolTagsStreaming(reproA)).toBe('Here:\n```js\nconst a = 1;\n\nDone.');

    const multiTrailing = 'Here:\n```js\nconst a = 1;\n\n<citations>\n<source num="1" title="Doc" origin="repo" />\n</citations>\n\n<AGENT_DONE>\nSummary\n</AGENT_DONE>';
    expect(stripProtocolTags(multiTrailing)).toBe('Here:\n```js\nconst a = 1;\n\n\n\n');
    expect(stripProtocolTagsForUi(multiTrailing)).toBe('Here:\n```js\nconst a = 1;');
    expect(stripProtocolTagsStreaming(multiTrailing)).toBe('Here:\n```js\nconst a = 1;');

    const reproB = '<AGENT_DONE>\n**Title**\n\nUse `x`:\n```\ncode\n</AGENT_DONE>';
    const expectedB = '**Title**\n\nUse `x`:\n```\ncode';
    expect(stripProtocolTagsForUi(reproB)).toBe(expectedB);
    expect(stripProtocolTagsStreaming(reproB)).toBe(expectedB);

    // Streaming partial closer on an unclosed fence inside a leading formatted AGENT_DONE is also held back cleanly.
    expect(stripProtocolTagsStreaming('<AGENT_DONE>\n**Title**\n\nUse `x`:\n```\ncode\n</AGENT_DO')).toBe(expectedB);

    // Closed fences containing protocol wrappers remain 100% verbatim.
    const closedWithDone = 'Example:\n```xml\n<AGENT_DONE>\nInside fence\n</AGENT_DONE>\n```';
    expect(stripProtocolTags(closedWithDone)).toBe(closedWithDone);
    expect(stripProtocolTagsForUi(closedWithDone)).toBe(closedWithDone);
    expect(stripProtocolTagsStreaming(closedWithDone)).toBe(closedWithDone);
  });

  it('protects 4-space list-indented fences and blockquoted fences containing protocol tags and blank lines', () => {
    // risk: list-indented (4+ spaces) and blockquoted (> ```) fences were not recognized, truncating protocol tags inside them.
    const listVisible = '1. Step:\n\n    ```bash\n    echo hi\n\n    echo \'<AGENT_DONE>\'\n    ```\n\nok';
    const listFull = `${ listVisible }\n\n<AGENT_DONE>\ns\n</AGENT_DONE>`;

    expect(stripProtocolTags(listFull)).toBe(`${ listVisible }\n\n`);
    expect(stripProtocolTagsForUi(listFull)).toBe(listVisible);
    expect(stripProtocolTagsStreaming(listFull)).toBe(listVisible);

    const quoteVisible = '> ```xml\n> <AGENT_DONE>\n>\n> hi\n> ```\n\nok';
    const quoteFull = `${ quoteVisible }\n\n<AGENT_DONE>\ns\n</AGENT_DONE>`;

    expect(stripProtocolTags(quoteFull)).toBe(`${ quoteVisible }\n\n`);
    expect(stripProtocolTagsForUi(quoteFull)).toBe(quoteVisible);
    expect(stripProtocolTagsStreaming(quoteFull)).toBe(quoteVisible);

    // Blockquoted inline multi-backtick span still obeys CommonMark info-string rule and does not open an unclosed fence.
    const quoteInline = '> ```<AGENT_DONE>```\n\n<AGENT_DONE>\ns\n</AGENT_DONE>';
    expect(stripProtocolTagsForUi(quoteInline)).toBe('> ```<AGENT_DONE>```');
    expect(stripProtocolTagsStreaming(quoteInline)).toBe('> ```<AGENT_DONE>```');
  });

  it('unmasks broken inline code spans when a stray backtick swallows a mid-line wrapper opener (R2-1)', () => {
    // risk: a stray backtick in prose paired with backticks inside a mid-line wrapper opener, leaking the wrapper body and closing tag.
    const repro1 = 'Press the ` key.\nAll set. <AGENT_DONE>\nRan `ls` fine\nNeeds user input: no\n</AGENT_DONE>';
    expect(stripProtocolTags(repro1)).toBe('Press the ` key.\nAll set. ');
    expect(stripProtocolTagsForUi(repro1)).toBe('Press the ` key.\nAll set.');
    expect(stripProtocolTagsStreaming(repro1)).toBe('Press the ` key.\nAll set.');

    const repro2 = 'Press ` key. <AGENT_DONE>Ran `ls` ok</AGENT_DONE>';
    expect(stripProtocolTags(repro2)).toBe('Press ` key. ');
    expect(stripProtocolTagsForUi(repro2)).toBe('Press ` key.');
    expect(stripProtocolTagsStreaming(repro2)).toBe('Press ` key.');

    // Earlier valid inline code span documenting <AGENT_DONE> stays intact when a later stray backtick breaks a mid-line wrapper.
    const earlierValidInline = 'Use `<AGENT_DONE>` carefully. Press the ` key.\nAll set. <AGENT_DONE>\nRan `ls` fine\n</AGENT_DONE>';
    expect(stripProtocolTags(earlierValidInline)).toBe('Use `<AGENT_DONE>` carefully. Press the ` key.\nAll set. ');
    expect(stripProtocolTagsForUi(earlierValidInline)).toBe('Use `<AGENT_DONE>` carefully. Press the ` key.\nAll set.');
    expect(stripProtocolTagsStreaming(earlierValidInline)).toBe('Use `<AGENT_DONE>` carefully. Press the ` key.\nAll set.');

    // Leading formatted AGENT_DONE documenting `<AGENT_DONE>` inline still unwraps cleanly.
    const leadingFormattedWithDoneCode = '<AGENT_DONE>\n**Summary** documents `<AGENT_DONE>`.\n\n**Next** done.\n</AGENT_DONE>';
    expect(stripProtocolTagsForUi(leadingFormattedWithDoneCode)).toBe('**Summary** documents `<AGENT_DONE>`.\n\n**Next** done.');
    expect(stripProtocolTagsStreaming(leadingFormattedWithDoneCode)).toBe('**Summary** documents `<AGENT_DONE>`.\n\n**Next** done.');
  });

  it('strips non-leading wrappers containing unclosed fences and trailing wrappers mentioning a second literal opener (R2-2)', () => {
    // risk: an unclosed fence inside a non-leading wrapper trapped its closing tag, and a second literal opener inside a trailing wrapper after an unclosed fence hid the real line-start opener.
    const repro3 = 'Answer.\n\n<AGENT_DONE>\nRan:\n```\nls\nNeeds user input: no\n</AGENT_DONE>';
    expect(stripProtocolTags(repro3)).toBe('Answer.\n\n');
    expect(stripProtocolTagsForUi(repro3)).toBe('Answer.');
    expect(stripProtocolTagsStreaming(repro3)).toBe('Answer.');

    const repro4 = 'Answer.\n\n<AGENT_BLOCKED>\n<BLOCKER_REASON>\n```\nerr\n</BLOCKER_REASON>\n</AGENT_BLOCKED>';
    expect(stripProtocolTags(repro4)).toBe('Answer.\n\n');
    expect(stripProtocolTagsForUi(repro4)).toBe('Answer.');
    expect(stripProtocolTagsStreaming(repro4)).toBe('Answer.');

    const repro5 = 'x\n```\ncode\n<AGENT_DONE>\nuse <AGENT_DONE> tag\n</AGENT_DONE>';
    expect(stripProtocolTags(repro5)).toBe('x\n```\ncode\n');
    expect(stripProtocolTagsForUi(repro5)).toBe('x\n```\ncode');
    expect(stripProtocolTagsStreaming(repro5)).toBe('x\n```\ncode');
  });

  it('never leaks protocol wrappers or bodies across any streamed prefix after a stray backtick (R3-1)', () => {
    // risk: streaming an unclosed inline code span after a stray backtick masked the rest of the line and leaked complete or partial wrappers.
    const cases: {
      input:           string;
      expected:        string;
      expectedRaw:     string;
      forbiddenTokens: string[];
    }[] = [
      {
        input:           'Press the ` key. <AGENT_DONE>Task finished.</AGENT_DONE>',
        expected:        'Press the ` key.',
        expectedRaw:     'Press the ` key. ',
        forbiddenTokens: ['<AGENT_DONE', 'Task finished', '</AGENT_DONE'],
      },
      {
        input:           'Press the ` key. <AGENT_BLOCKED><BLOCKER_REASON>no token</BLOCKER_REASON></AGENT_BLOCKED>',
        expected:        'Press the ` key.',
        expectedRaw:     'Press the ` key. ',
        forbiddenTokens: ['<AGENT_BLOCKED', '<BLOCKER_REASON', 'no token', '</AGENT_BLOCKED'],
      },
      {
        input:           'Press the ` key [1]. <citations><source num="1" title="t" origin="o" /></citations>',
        expected:        'Press the ` key [1].',
        expectedRaw:     'Press the ` key [1]. ',
        forbiddenTokens: ['<citations', '<source', 'title="t"', '</citations'],
      },
      {
        input:           'Press the ` key.\nAll set. <AGENT_DONE>\nRan `ls` fine\nNeeds user input: no\n</AGENT_DONE>',
        expected:        'Press the ` key.\nAll set.',
        expectedRaw:     'Press the ` key.\nAll set. ',
        forbiddenTokens: ['<AGENT_DONE', 'Ran', '`ls`', 'Needs user input', '</AGENT_DONE'],
      },
      {
        input:           'Press ` key. <AGENT_DONE>Ran `ls` ok</AGENT_DONE>',
        expected:        'Press ` key.',
        expectedRaw:     'Press ` key. ',
        forbiddenTokens: ['<AGENT_DONE', 'Ran', '`ls`', 'ok', '</AGENT_DONE'],
      },
    ];

    for (const { input, expected, expectedRaw, forbiddenTokens } of cases) {
      for (let len = 1; len <= input.length; len++) {
        const streamed = stripProtocolTagsStreaming(input.slice(0, len));
        for (const token of forbiddenTokens) {
          expect(streamed, `leaked "${ token }" at prefix len=${ len }: ${ JSON.stringify(input.slice(0, len)) }`).not.toContain(token);
        }
        expect(expected.startsWith(streamed), `unexpected prefix growth at len=${ len }: ${ JSON.stringify(streamed) }`).toBe(true);
      }
      expect(stripProtocolTags(input)).toBe(expectedRaw);
      expect(stripProtocolTagsForUi(input)).toBe(expected);
      expect(stripProtocolTagsStreaming(input)).toBe(expected);
    }

    // Multi-backtick inline spans still stream chunk-by-chunk with zero truncation.
    const multiInline = 'Use `` `<AGENT_DONE>` `` inline.';
    for (let len = 1; len <= multiInline.length; len++) {
      const chunk = multiInline.slice(0, len);
      expect(stripProtocolTagsStreaming(chunk)).toBe(chunk.trim());
    }
  });

  it('never leaks wrapper bodies mid-stream when the wrapper mentions its own closing tag in inline code (R3-2)', () => {
    // risk: unmasking a following inline `</TAG>` during streaming caused premature pair-closing and leaked the remainder of the wrapper body.
    const cases: {
      input:           string;
      expected:        string;
      expectedRaw:     string;
      forbiddenTokens: string[];
    }[] = [
      {
        input:           'Answer.\n\n<AGENT_DONE>\nI explained `</AGENT_DONE>` usage.\nNeeds user input: no\n</AGENT_DONE>',
        expected:        'Answer.',
        expectedRaw:     'Answer.\n\n',
        forbiddenTokens: ['<AGENT_DONE', 'I explained', '</AGENT_DONE', 'usage.', 'Needs user input'],
      },
      {
        input:           'Answer.\n\n<AGENT_BLOCKED>\n<BLOCKER_REASON>parser choked on `</AGENT_BLOCKED>` token</BLOCKER_REASON>\n</AGENT_BLOCKED>',
        expected:        'Answer.',
        expectedRaw:     'Answer.\n\n',
        forbiddenTokens: ['<AGENT_BLOCKED', '<BLOCKER_REASON', 'parser choked', '</AGENT_BLOCKED', 'token'],
      },
    ];

    for (const { input, expected, expectedRaw, forbiddenTokens } of cases) {
      for (let len = 1; len <= input.length; len++) {
        const streamed = stripProtocolTagsStreaming(input.slice(0, len));
        for (const token of forbiddenTokens) {
          expect(streamed, `leaked "${ token }" at prefix len=${ len }: ${ JSON.stringify(input.slice(0, len)) }`).not.toContain(token);
        }
        expect(expected.startsWith(streamed), `unexpected prefix output at len=${ len }: ${ JSON.stringify(streamed) }`).toBe(true);
      }
      expect(stripProtocolTags(input)).toBe(expectedRaw);
      expect(stripProtocolTagsForUi(input)).toBe(expected);
      expect(stripProtocolTagsStreaming(input)).toBe(expected);
    }
  });

  it('strips real wrappers after an unclosed prose fence across all four wrapper shapes (R3-3)', () => {
    // risk: unclosed prose fences hid wrappers that contained nested fences, inline closing-tag mentions, trailing prose, or mid-line openers.
    const repro3a = 'Output:\n```\ncode\n<AGENT_DONE>\nRan:\n```\nls\n```\nNeeds user input: no\n</AGENT_DONE>';
    expect(stripProtocolTags(repro3a)).toBe('Output:\n```\ncode\n');
    expect(stripProtocolTagsForUi(repro3a)).toBe('Output:\n```\ncode');
    expect(stripProtocolTagsStreaming(repro3a)).toBe('Output:\n```\ncode');

    const repro3b = 'Output:\n```\ncode\n<AGENT_DONE>\nexplained `</AGENT_DONE>`\n</AGENT_DONE>';
    expect(stripProtocolTags(repro3b)).toBe('Output:\n```\ncode\n');
    expect(stripProtocolTagsForUi(repro3b)).toBe('Output:\n```\ncode');
    expect(stripProtocolTagsStreaming(repro3b)).toBe('Output:\n```\ncode');

    const repro3c = 'x\n```\ncode\n<AGENT_DONE>\nSECRET\n</AGENT_DONE>\ntrailing';
    expect(stripProtocolTags(repro3c)).toBe('x\n```\ncode\n\ntrailing');
    expect(stripProtocolTagsForUi(repro3c)).toBe('x\n```\ncode\n\ntrailing');
    // Unclosed-fence streaming holds back after the wrapper opener until the fence closes or completed-output sanitization runs (zero SECRET leak).
    expect(stripProtocolTagsStreaming(repro3c)).toBe('x\n```\ncode');

    const repro3d = 'x\n```\ncode\nDone. <AGENT_DONE>SECRET</AGENT_DONE>';
    expect(stripProtocolTags(repro3d)).toBe('x\n```\ncode\nDone. ');
    expect(stripProtocolTagsForUi(repro3d)).toBe('x\n```\ncode\nDone.');
    expect(stripProtocolTagsStreaming(repro3d)).toBe('x\n```\ncode\nDone.');
  });

  it('does not unmask a pure self-contained inline tag mention when a bare closing tag follows in prose (R3-4)', () => {
    // risk: unmasking a pure `<AGENT_DONE>` inline code mention caused a later bare </AGENT_DONE> to delete the prose between them.
    const singleBacktick = 'Use `<AGENT_DONE>` to finish. A bare </AGENT_DONE> closes it.';
    expect(stripProtocolTags(singleBacktick)).toBe(singleBacktick);
    expect(stripProtocolTagsForUi(singleBacktick)).toBe(singleBacktick);
    expect(stripProtocolTagsStreaming(singleBacktick)).toBe(singleBacktick);

    const doubleBacktick = 'Use `` `<AGENT_DONE>` `` to finish. A bare </AGENT_DONE> closes it.';
    expect(stripProtocolTags(doubleBacktick)).toBe(doubleBacktick);
    expect(stripProtocolTagsForUi(doubleBacktick)).toBe(doubleBacktick);
    expect(stripProtocolTagsStreaming(doubleBacktick)).toBe(doubleBacktick);
  });

  it('never leaks wrappers or bodies across any streamed prefix for stray backticks without punctuation (R4-1)', () => {
    // risk: stray backticks inside words, identifiers, parens, or multi-backtick prose skipped punctuation heuristics and masked trailing wrappers.
    const completeCases: {
      input:           string;
      expected:        string;
      expectedRaw:     string;
      forbiddenTokens: string[];
    }[] = [
      {
        input:           'Don`t worry <AGENT_DONE>SECRET</AGENT_DONE>',
        expected:        'Don`t worry',
        expectedRaw:     'Don`t worry ',
        forbiddenTokens: ['<AGENT_DONE', 'SECRET', '</AGENT_DONE'],
      },
      {
        input:           'The `key is here <AGENT_DONE>SECRET</AGENT_DONE>',
        expected:        'The `key is here',
        expectedRaw:     'The `key is here ',
        forbiddenTokens: ['<AGENT_DONE', 'SECRET', '</AGENT_DONE'],
      },
      {
        input:           'The `x <AGENT_BLOCKED><BLOCKER_REASON>SECRET</BLOCKER_REASON><UNBLOCK_REQUIREMENTS>SECRET</UNBLOCK_REQUIREMENTS></AGENT_BLOCKED>',
        expected:        'The `x',
        expectedRaw:     'The `x ',
        forbiddenTokens: ['<AGENT_BLOCKED', '<BLOCKER_REASON', '<UNBLOCK_REQUIREMENTS', 'SECRET', '</AGENT_BLOCKED'],
      },
      {
        input:           'See the `x [1] <citations><source num="1" title="SECRET" origin="o" /></citations>',
        expected:        'See the `x [1]',
        expectedRaw:     'See the `x [1] ',
        forbiddenTokens: ['<citations', '<source', 'SECRET', '</citations'],
      },
      {
        input:           'Working on `it <AGENT_CONTINUE><STATUS_REPORT>SECRET</STATUS_REPORT></AGENT_CONTINUE>',
        expected:        'Working on `it',
        expectedRaw:     'Working on `it ',
        forbiddenTokens: ['<AGENT_CONTINUE', '<STATUS_REPORT', 'SECRET', '</AGENT_CONTINUE'],
      },
      {
        input:           'Press (`) <AGENT_DONE>SECRET</AGENT_DONE>',
        expected:        'Press (`)',
        expectedRaw:     'Press (`) ',
        forbiddenTokens: ['<AGENT_DONE', 'SECRET', '</AGENT_DONE'],
      },
      {
        input:           'Type `` to quote <AGENT_DONE>SECRET</AGENT_DONE>',
        expected:        'Type `` to quote',
        expectedRaw:     'Type `` to quote ',
        forbiddenTokens: ['<AGENT_DONE', 'SECRET', '</AGENT_DONE'],
      },
      {
        input:           'It`s fine <speak>SECRET</speak> and <AGENT_DONE>SECRET</AGENT_DONE>',
        expected:        'It`s fine  and',
        expectedRaw:     'It`s fine  and ',
        forbiddenTokens: ['<speak', '</speak', '<AGENT_DONE', '</AGENT_DONE', 'SECRET'],
      },
    ];

    for (const { input, expected, expectedRaw, forbiddenTokens } of completeCases) {
      for (let len = 1; len <= input.length; len++) {
        const streamed = stripProtocolTagsStreaming(input.slice(0, len));
        for (const token of forbiddenTokens) {
          expect(streamed, `leaked "${ token }" at prefix len=${ len }: ${ JSON.stringify(input.slice(0, len)) }`).not.toContain(token);
        }
        expect(expected.startsWith(streamed), `unexpected prefix output at len=${ len }: ${ JSON.stringify(streamed) }`).toBe(true);
      }
      expect(stripProtocolTags(input)).toBe(expectedRaw);
      expect(stripProtocolTagsForUi(input)).toBe(expected);
      expect(stripProtocolTagsStreaming(input)).toBe(expected);
    }

    // R4-1 case 3: stray backtick before prose without punctuation pairing with backticks inside the wrapper
    // still strips 100% cleanly on completed output via unmaskBrokenProtocolWrappers.
    const strayNoPunctWithInnerTicks = 'Run `ls now <AGENT_DONE>SECRET `ls` SECRET</AGENT_DONE>';
    expect(stripProtocolTags(strayNoPunctWithInnerTicks)).toBe('Run `ls now ');
    expect(stripProtocolTagsForUi(strayNoPunctWithInnerTicks)).toBe('Run `ls now');
    expect(stripProtocolTagsStreaming(strayNoPunctWithInnerTicks)).toBe('Run `ls now');

    // Cut-off turn with unclosed wrapper after a stray backtick truncates cleanly on every prefix.
    const cutoff = 'The `key is here <AGENT_DONE>SECRET and more SECRET';
    const expectedCutoff = 'The `key is here';
    for (let len = 1; len <= cutoff.length; len++) {
      const streamed = stripProtocolTagsStreaming(cutoff.slice(0, len));
      for (const token of ['<AGENT_DONE', 'SECRET', 'and more']) {
        expect(streamed, `leaked "${ token }" at prefix len=${ len }: ${ JSON.stringify(cutoff.slice(0, len)) }`).not.toContain(token);
      }
      expect(expectedCutoff.startsWith(streamed), `unexpected prefix output at len=${ len }: ${ JSON.stringify(streamed) }`).toBe(true);
    }
    expect(stripProtocolTagsStreaming(cutoff)).toBe(expectedCutoff);

    // Valid closed inline spans with paired tags embedded in prose remain intact.
    const validPairedWithProse = 'Example: `foo <AGENT_DONE>example</AGENT_DONE> bar` stays visible.';
    expect(stripProtocolTags(validPairedWithProse)).toBe(validPairedWithProse);
    expect(stripProtocolTagsForUi(validPairedWithProse)).toBe(validPairedWithProse);
    expect(stripProtocolTagsStreaming(validPairedWithProse)).toBe(validPairedWithProse);
  });

  it('preserves completed paired inline wrappers and streams unpaired inline tag mentions monotonically (R4-3, T1-8)', () => {
    // risk: fail-closed unclosed-span rules must keep completed paired inline wrappers intact and stream unpaired tag mentions with zero flicker.
    const completedPaired = [
      'The `<AGENT_DONE>summary</AGENT_DONE>` wrapper',
      'The `` `<AGENT_DONE>summary</AGENT_DONE>` `` wrapper',
    ];

    for (const s of completedPaired) {
      expect(stripProtocolTags(s)).toBe(s);
      expect(stripProtocolTagsForUi(s)).toBe(s);
      expect(stripProtocolTagsStreaming(s)).toBe(s);
    }

    const unpairedMentions = [
      'The `<AGENT_DONE>` wrapper',
      'The `` `<AGENT_DONE>` `` wrapper',
    ];

    for (const s of unpairedMentions) {
      let prev = '';
      for (let len = 1; len <= s.length; len++) {
        const prefix = s.slice(0, len);
        const streamed = stripProtocolTagsStreaming(prefix);
        expect(streamed, `flicker at prefix len=${ len }: ${ JSON.stringify(prefix) }`).toBe(prefix.trim());
        expect(streamed.length >= prev.length && streamed.startsWith(prev), `stream shrank at len=${ len }: ${ JSON.stringify(prev) } -> ${ JSON.stringify(streamed) }`).toBe(true);
        prev = streamed;
      }
      expect(stripProtocolTags(s)).toBe(s);
      expect(stripProtocolTagsForUi(s)).toBe(s);
    }
  });

  it('fails closed on unclosed streaming inline spans after stray backticks and non-protocol HTML tags (R5-1, R5-3)', () => {
    // risk: overly permissive unclosed inline-span masking allowed stray backticks followed by whitespace, HTML tags, or complete wrappers to leak wrapper bodies.
    const strictCompleteCases: {
      input:           string;
      expected:        string;
      expectedRaw:     string;
      forbiddenTokens: string[];
      checkMonotonic?: boolean;
    }[] = [
      {
        input:           'Press ` <AGENT_DONE>SECRET</AGENT_DONE>',
        expected:        'Press `',
        expectedRaw:     'Press ` ',
        forbiddenTokens: ['<AGENT_DONE', 'SECRET', '</AGENT_DONE'],
      },
      {
        input:           'see `<b> tag <AGENT_DONE>SECRET</AGENT_DONE>',
        expected:        'see `<b> tag',
        expectedRaw:     'see `<b> tag ',
        forbiddenTokens: ['<AGENT_DONE', 'SECRET', '</AGENT_DONE'],
      },
      {
        input:           'Markdown uses ` <citations><source num="1" title="SECRET" origin="o" /></citations>',
        expected:        'Markdown uses `',
        expectedRaw:     'Markdown uses ` ',
        forbiddenTokens: ['<citations', '<source', 'SECRET', '</citations'],
      },
      {
        input:           'Quote char: ` <AGENT_BLOCKED><BLOCKER_REASON>SECRET</BLOCKER_REASON></AGENT_BLOCKED>',
        expected:        'Quote char: `',
        expectedRaw:     'Quote char: ` ',
        forbiddenTokens: ['<AGENT_BLOCKED', '<BLOCKER_REASON', 'SECRET', '</AGENT_BLOCKED'],
      },
      {
        input:           'The backtick key is ` <AGENT_DONE>\nSECRET\nNeeds user input: no\n</AGENT_DONE>',
        expected:        'The backtick key is `',
        expectedRaw:     'The backtick key is ` ',
        forbiddenTokens: ['<AGENT_DONE', 'SECRET', 'Needs user input', '</AGENT_DONE'],
        checkMonotonic:  true,
      },
    ];

    for (const { input, expected, expectedRaw, forbiddenTokens, checkMonotonic } of strictCompleteCases) {
      let prev = '';
      for (let len = 1; len <= input.length; len++) {
        const streamed = stripProtocolTagsStreaming(input.slice(0, len));
        for (const token of forbiddenTokens) {
          expect(streamed, `leaked "${ token }" at prefix len=${ len }: ${ JSON.stringify(input.slice(0, len)) }`).not.toContain(token);
        }
        expect(expected.startsWith(streamed), `unexpected prefix output at len=${ len }: ${ JSON.stringify(streamed) }`).toBe(true);
        if (checkMonotonic) {
          expect(streamed.length >= prev.length && streamed.startsWith(prev), `stream shrank at len=${ len }: ${ JSON.stringify(prev) } -> ${ JSON.stringify(streamed) }`).toBe(true);
          prev = streamed;
        }
      }
      expect(stripProtocolTags(input)).toBe(expectedRaw);
      expect(stripProtocolTagsForUi(input)).toBe(expected);
      expect(stripProtocolTagsStreaming(input)).toBe(expected);
    }

    // Repro 5: cut-off turn after 1-tick stray backtick + space never leaks wrapper or body.
    const cutoffSpace = 'Press ` <AGENT_DONE>SECRET and cut off';
    const expectedCutoffSpace = 'Press `';
    for (let len = 1; len <= cutoffSpace.length; len++) {
      const streamed = stripProtocolTagsStreaming(cutoffSpace.slice(0, len));
      for (const token of ['<AGENT_DONE', 'SECRET', 'and cut off']) {
        expect(streamed, `leaked "${ token }" at prefix len=${ len }: ${ JSON.stringify(cutoffSpace.slice(0, len)) }`).not.toContain(token);
      }
      expect(expectedCutoffSpace.startsWith(streamed), `unexpected prefix output at len=${ len }: ${ JSON.stringify(streamed) }`).toBe(true);
    }
    expect(stripProtocolTagsStreaming(cutoffSpace)).toBe(expectedCutoffSpace);

    // Repro 6: stray backtick directly touching a complete wrapper fails closed with zero body leaks.
    const touchingWrapper = 'x`<AGENT_DONE>SECRET</AGENT_DONE>';
    for (let len = 1; len <= touchingWrapper.length; len++) {
      const streamed = stripProtocolTagsStreaming(touchingWrapper.slice(0, len));
      for (const token of ['SECRET', '</AGENT_DONE']) {
        expect(streamed, `leaked "${ token }" at prefix len=${ len }: ${ JSON.stringify(touchingWrapper.slice(0, len)) }`).not.toContain(token);
      }
    }
    expect(stripProtocolTags(touchingWrapper)).toBe('x`');
    expect(stripProtocolTagsForUi(touchingWrapper)).toBe('x`');
    expect(stripProtocolTagsStreaming(touchingWrapper)).toBe('x`');
  });

  it('preserves closed inline code spans containing text before an unpaired protocol tag opener (R5-2, R5-3)', () => {
    // risk: rejecting closed inline spans that did not start directly with `<` broke valid shell/regex/code examples mentioning protocol tags.
    const cases = [
      'Use `grep "<AGENT_DONE>" file` to find it. More prose here.',
      'The regex `/<AGENT_DONE\\b/` matches openers. More prose.',
      "Call `text.includes('<AGENT_DONE>')` first, then continue.",
      'Emit `foo <AGENT_DONE> bar` to end. Then more.',
      'Use `x = "<citations>"` in code. Then more.',
    ];

    for (const prose of cases) {
      expect(stripProtocolTags(prose)).toBe(prose);
      expect(stripProtocolTagsForUi(prose)).toBe(prose);
      expect(stripProtocolTagsStreaming(prose)).toBe(prose);
      expect(stripProtocolTagsForUi(`${ prose }\n\n<AGENT_DONE>\nDone\n</AGENT_DONE>`)).toBe(prose);
      expect(stripProtocolTagsStreaming(`${ prose }\n\n<AGENT_DONE>\nDone\n</AGENT_DONE>`)).toBe(prose);
    }
  });

  it('unwraps leading formatted AGENT_DONE replies when <citations> appears in inline or fenced code (T1-8)', () => {
    // risk: splitting restored body on <citations> instead of maskedBody wiped leading formatted replies documenting <citations>.
    const inlineCitations = '<AGENT_DONE>\n**Summary** documents `<citations>`.\n\n**Next** done.\n</AGENT_DONE>';
    const expectedInline = '**Summary** documents `<citations>`.\n\n**Next** done.';

    expect(stripProtocolTagsForUi(inlineCitations)).toBe(expectedInline);
    expect(stripProtocolTagsStreaming(inlineCitations)).toBe(expectedInline);

    const fencedCitations = [
      '<AGENT_DONE>',
      '**Summary** shows:',
      '',
      '```xml',
      '<citations><source num="1" title="Doc" origin="repo" /></citations>',
      '```',
      '',
      'Use `x`.',
      '</AGENT_DONE>',
    ].join('\n');
    const expectedFenced = [
      '**Summary** shows:',
      '',
      '```xml',
      '<citations><source num="1" title="Doc" origin="repo" /></citations>',
      '```',
      '',
      'Use `x`.',
    ].join('\n');

    expect(stripProtocolTagsForUi(fencedCitations)).toBe(expectedFenced);
    expect(stripProtocolTagsStreaming(fencedCitations)).toBe(expectedFenced);

    // Real trailing <citations> outside code is still stripped while inline `<citations>` stays intact.
    const inlinePlusRealCitations = [
      '<AGENT_DONE>',
      '**Summary** documents `<citations>`.',
      '',
      '**Next** done.',
      '',
      '<citations><source num="1" title="Doc" origin="repo" /></citations>',
      '</AGENT_DONE>',
    ].join('\n');
    expect(stripProtocolTagsForUi(inlinePlusRealCitations)).toBe(expectedInline);
    expect(stripProtocolTagsStreaming(inlinePlusRealCitations)).toBe(expectedInline);

    // Formatting tokens inside a real trailing <citations> block must not pass the formatting guard.
    const onlyCitationsFormatted = '<AGENT_DONE>\nPlain summary only.\n\n<citations><source num="1" title="**Bold** `code`" origin="repo" /></citations>\n</AGENT_DONE>';
    expect(stripProtocolTagsForUi(onlyCitationsFormatted)).toBe('');
    expect(stripProtocolTagsStreaming(onlyCitationsFormatted)).toBe('');
  });

  it('streams inline code spans containing closing inner protocol tags without a 1-chunk blink while still stripping unquoted closing tags (T1-8)', () => {
    // risk: unclosed streaming inline spans with closing inner tags like `</STATUS_REPORT>` shrank for one chunk before the closing backtick arrived.
    const monotonicCases = [
      'We strip `</STATUS_REPORT>` cleanly.',
      'We strip `</STATUS_MESSAGE>` cleanly.',
      'We strip `</KEY_RESULT>` cleanly.',
      'We strip `</BLOCKER_REASON>` cleanly.',
      'We strip `</UNBLOCK_REQUIREMENTS>` cleanly.',
      'We strip `` `</STATUS_REPORT>` `` cleanly.',
      'We strip `` `</BLOCKER_REASON>` `` cleanly.',
    ];

    for (const s of monotonicCases) {
      let prev = '';
      for (let len = 1; len <= s.length; len++) {
        const prefix = s.slice(0, len);
        const streamed = stripProtocolTagsStreaming(prefix);
        expect(streamed, `blink at prefix len=${ len }: ${ JSON.stringify(prefix) }`).toBe(prefix.trim());
        expect(streamed.length >= prev.length && streamed.startsWith(prev), `stream shrank at len=${ len }: ${ JSON.stringify(prev) } -> ${ JSON.stringify(streamed) }`).toBe(true);
        prev = streamed;
      }
      expect(stripProtocolTags(s)).toBe(s);
      expect(stripProtocolTagsForUi(s)).toBe(s);
    }

    // Real standalone closing inner tags outside code and after stray backticks still fail closed and strip cleanly.
    expect(stripProtocolTags('We strip </STATUS_REPORT> cleanly.')).toBe('We strip  cleanly.');
    expect(stripProtocolTagsForUi('We strip </STATUS_REPORT> cleanly.')).toBe('We strip  cleanly.');
    expect(stripProtocolTagsStreaming('We strip </STATUS_REPORT> cleanly.')).toBe('We strip  cleanly.');

    expect(stripProtocolTags('We strip ` </STATUS_REPORT>')).toBe('We strip ` ');
    expect(stripProtocolTagsForUi('We strip ` </STATUS_REPORT>')).toBe('We strip `');
    expect(stripProtocolTagsStreaming('We strip ` </STATUS_REPORT>')).toBe('We strip `');

    expect(stripProtocolTags('We strip `</STATUS_REPORT> foo')).toBe('We strip ` foo');
    expect(stripProtocolTagsForUi('We strip `</STATUS_REPORT> foo')).toBe('We strip ` foo');
    expect(stripProtocolTagsStreaming('We strip `</STATUS_REPORT> foo')).toBe('We strip ` foo');
  });

  it('preserves closed fenced code blocks verbatim when a bare closing protocol tag appears later in prose (T1-9)', () => {
    // risk: unmaskBrokenProtocolWrappers unmasked closed fenced code blocks on a later bare closing tag, deleting the fence and prose.
    const verbatimCases = [
      'Opener:\n```xml\n<AGENT_DONE>\n```\nAnd closer is </AGENT_DONE> in prose.',
      'Opener:\n~~~xml\n<AGENT_DONE>\n~~~\nAnd closer is </AGENT_DONE> in prose.',
      'Opener:\n```\n<AGENT_DONE>\n```\nAnd closer is </AGENT_DONE> in prose.',
      'Opener:\n```xml\n<!-- wrapper -->\n<AGENT_DONE>\nsummary\n```\nAnd closer is </AGENT_DONE> in prose.',
      'Opener:\n```xml\n<AGENT_DONE>\n```\n</AGENT_DONE>',
      'Opener:\n```xml\n<AGENT_BLOCKED>\n```\nAnd closer is </AGENT_BLOCKED> in prose.',
      'Opener:\n```xml\n<AGENT_DONE>\n```\n~~~\ncode\n</AGENT_DONE>',
    ];

    for (const input of verbatimCases) {
      expect(stripProtocolTags(input), `stripProtocolTags mutated: ${ JSON.stringify(input) }`).toBe(input);
      expect(stripProtocolTagsForUi(input), `stripProtocolTagsForUi mutated: ${ JSON.stringify(input) }`).toBe(input);
      expect(stripProtocolTagsStreaming(input), `stripProtocolTagsStreaming mutated: ${ JSON.stringify(input) }`).toBe(input);
    }

    // A closed fence containing a closing tag inside a real wrapper must not prematurely close the wrapper.
    const wrappedWithClosedFenceCloser = 'Answer.\n\n<AGENT_DONE>\nDocs:\n```xml\n</AGENT_DONE>\n```\nReal summary\n</AGENT_DONE>';
    expect(stripProtocolTags(wrappedWithClosedFenceCloser)).toBe('Answer.\n\n');
    expect(stripProtocolTagsForUi(wrappedWithClosedFenceCloser)).toBe('Answer.');
    expect(stripProtocolTagsStreaming(wrappedWithClosedFenceCloser)).toBe('Answer.');
  });

  it('streams fenced code blocks containing complete protocol wrappers monotonically with zero mid-stream collapse (T1-9)', () => {
    // risk: running unclosed-fence wrapper stripping while streaming caused 105->23 char collapses before the closing fence arrived.
    const monotonicCases = [
      [
        'Example wrapper:',
        '```xml',
        '<AGENT_CONTINUE>',
        '<STATUS_REPORT>Waiting on build</STATUS_REPORT>',
        '</AGENT_CONTINUE>',
        '```',
        'And prose after the fence.',
      ].join('\n'),
      [
        'Tilde fence:',
        '   ~~~~xml',
        '<AGENT_BLOCKED>',
        '<BLOCKER_REASON>Need token</BLOCKER_REASON>',
        '~~~',
        '</AGENT_BLOCKED>',
        '   ~~~~   ',
        'After tilde fence.',
      ].join('\n'),
      [
        'Example:',
        '```xml',
        '<AGENT_DONE>',
        'Inside fence',
        '</AGENT_DONE>',
        '```',
      ].join('\n'),
      [
        'Example:',
        '```xml',
        '<!-- comment -->',
        '<AGENT_CONTINUE>',
        '<STATUS_REPORT>hi</STATUS_REPORT>',
        '</AGENT_CONTINUE>',
        '```',
        'After.',
      ].join('\n'),
      [
        'Block 1:',
        '```xml',
        '<AGENT_DONE>',
        '```',
        'Block 2:',
        '```xml',
        '</AGENT_DONE>',
        '```',
        'After.',
      ].join('\n'),
    ];

    for (const s of monotonicCases) {
      let prev = '';
      for (let len = 1; len <= s.length; len++) {
        const prefix = s.slice(0, len);
        const streamed = stripProtocolTagsStreaming(prefix);
        expect(s.startsWith(streamed), `non-prefix output at len=${ len }: ${ JSON.stringify(streamed) }`).toBe(true);
        expect(streamed.length >= prev.length && streamed.startsWith(prev), `stream shrank at len=${ len }: ${ JSON.stringify(prev) } -> ${ JSON.stringify(streamed) }`).toBe(true);
        prev = streamed;
      }
      expect(stripProtocolTagsStreaming(s)).toBe(s);
      expect(stripProtocolTags(s)).toBe(s);
      expect(stripProtocolTagsForUi(s)).toBe(s);
    }

    // Leading formatted AGENT_DONE streaming a fenced <AGENT_DONE>...</AGENT_DONE> must hold back cleanly and never shrink.
    const formattedWithFencedDone = [
      '<AGENT_DONE>',
      '**Summary** uses `x`:',
      '',
      '```xml',
      '<AGENT_DONE>',
      'Inside example',
      '</AGENT_DONE>',
      '```',
      '',
      '**Done** cleanly.',
      '</AGENT_DONE>',
    ].join('\n');
    const partialMidFence = formattedWithFencedDone.slice(0, formattedWithFencedDone.indexOf('\n```\n'));
    expect(stripProtocolTagsStreaming(partialMidFence)).toBe(
      '**Summary** uses `x`:\n\n```xml',
    );
    const expectedFormattedFencedDone = [
      '**Summary** uses `x`:',
      '',
      '```xml',
      '<AGENT_DONE>',
      'Inside example',
      '</AGENT_DONE>',
      '```',
      '',
      '**Done** cleanly.',
    ].join('\n');
    {
      let prev = '';
      for (let len = 1; len <= formattedWithFencedDone.length; len++) {
        const streamed = stripProtocolTagsStreaming(formattedWithFencedDone.slice(0, len));
        expect(streamed.length >= prev.length && streamed.startsWith(prev), `formattedWithFencedDone shrank at len=${ len }: ${ JSON.stringify(prev) } -> ${ JSON.stringify(streamed) }`).toBe(true);
        prev = streamed;
      }
    }
    expect(stripProtocolTagsForUi(formattedWithFencedDone)).toBe(expectedFormattedFencedDone);
    expect(stripProtocolTagsStreaming(formattedWithFencedDone)).toBe(expectedFormattedFencedDone);

    // Leading formatted AGENT_DONE streaming a fenced <AGENT_CONTINUE>...</AGENT_CONTINUE> must hold back cleanly and never shrink.
    const formattedWithFencedContinue = [
      '<AGENT_DONE>',
      '**Summary** uses `x`:',
      '',
      '```xml',
      '<AGENT_CONTINUE>',
      '<STATUS_REPORT>hi</STATUS_REPORT>',
      '</AGENT_CONTINUE>',
      '```',
      '',
      '**Done** cleanly.',
      '</AGENT_DONE>',
    ].join('\n');
    const partialMidContinueFence = formattedWithFencedContinue.slice(0, formattedWithFencedContinue.indexOf('\n```\n'));
    expect(stripProtocolTagsStreaming(partialMidContinueFence)).toBe(
      '**Summary** uses `x`:\n\n```xml',
    );
    const expectedFormattedFencedContinue = [
      '**Summary** uses `x`:',
      '',
      '```xml',
      '<AGENT_CONTINUE>',
      '<STATUS_REPORT>hi</STATUS_REPORT>',
      '</AGENT_CONTINUE>',
      '```',
      '',
      '**Done** cleanly.',
    ].join('\n');
    {
      let prev = '';
      for (let len = 1; len <= formattedWithFencedContinue.length; len++) {
        const streamed = stripProtocolTagsStreaming(formattedWithFencedContinue.slice(0, len));
        expect(streamed.length >= prev.length && streamed.startsWith(prev), `formattedWithFencedContinue shrank at len=${ len }: ${ JSON.stringify(prev) } -> ${ JSON.stringify(streamed) }`).toBe(true);
        prev = streamed;
      }
    }
    expect(stripProtocolTagsForUi(formattedWithFencedContinue)).toBe(expectedFormattedFencedContinue);
    expect(stripProtocolTagsStreaming(formattedWithFencedContinue)).toBe(expectedFormattedFencedContinue);
  });

  it('strips bare real wrappers whose closer is trapped inside a following closed fence (F1)', () => {
    // risk: skipping closed_fence in the forward unmasking pass leaked wrapper bodies when an unclosed fence inside a wrapper closed on a later fence.
    const repro1 = 'KEEP\n<AGENT_DONE>\nSECRET summary\n```\ntruncated code\n</AGENT_DONE>\n\nMore text:\n```\nfoo\n```\nend';
    expect(stripProtocolTags(repro1)).toBe('KEEP\n\n\nMore text:\n```\nfoo\n```\nend');
    expect(stripProtocolTagsForUi(repro1)).toBe('KEEP\n\n\nMore text:\n```\nfoo\n```\nend');

    const repro2 = '<speak>\n```\nSECRET\n</speak>\n```\n';
    expect(stripProtocolTags(repro2)).toBe('\n```\n');
    expect(stripProtocolTags(repro2)).not.toContain('SECRET');
    expect(stripProtocolTagsForUi(repro2)).toBe('```');
    expect(stripProtocolTagsForUi(repro2)).not.toContain('SECRET');
  });

  it('strips real wrappers when a stray unclosed fence is closed by a fence inside the wrapper body with a nested info-string opener (F2)', () => {
    // risk: a stray unclosed fence closed by the closing fence of an info-string code block inside a wrapper masked the wrapper opener as closed_fence.
    const repro = 'KEEP\n```\ncode\n<AGENT_DONE>\nSECRET\n```js\nSECRET2\n```\n</AGENT_DONE>';
    expect(stripProtocolTags(repro)).toBe('KEEP\n```\ncode\n');
    expect(stripProtocolTagsForUi(repro)).toBe('KEEP\n```\ncode');
    expect(stripProtocolTagsStreaming(repro)).toBe('KEEP\n```\ncode');
  });

  it('never leaks protocol wrappers or bodies across any streamed prefix after an unclosed fence (F3)', () => {
    // risk: failing to hold back open-fence protocol openers during streaming leaked raw wrappers and secret bodies on live frames and terminal flush.
    const cases: {
      input:           string;
      expected:        string;
      forbiddenTokens: string[];
    }[] = [
      {
        input:           'Here:\n```js\nconst a = 1;\n\nDone.\n\n<AGENT_DONE>\nSummary\nNeeds user input: no\n</AGENT_DONE>',
        expected:        'Here:\n```js\nconst a = 1;\n\nDone.',
        forbiddenTokens: ['<AGENT_DONE', 'Summary', 'Needs user input', '</AGENT_DONE'],
      },
      {
        // Unclosed-fence streaming holds back after the wrapper opener until the fence closes or completed-output sanitization runs (zero SECRET leak).
        input:           'x\n```\ncode\n<AGENT_DONE>\nSECRET\n</AGENT_DONE>\ntrailing',
        expected:        'x\n```\ncode',
        forbiddenTokens: ['<AGENT_DONE', 'SECRET', '</AGENT_DONE'],
      },
      {
        input:           'x\n```\ncode\nDone. <AGENT_DONE>SECRET</AGENT_DONE>',
        expected:        'x\n```\ncode\nDone.',
        forbiddenTokens: ['<AGENT_DONE', 'SECRET', '</AGENT_DONE'],
      },
      {
        input:           'Reply\n```\ncode\n<overheard>SECRET note</overheard>',
        expected:        'Reply\n```\ncode',
        forbiddenTokens: ['<overheard', 'SECRET', '</overheard'],
      },
      {
        input:           'Reply\n```\ncode\n<speak>SECRET spoken</speak>',
        expected:        'Reply\n```\ncode',
        forbiddenTokens: ['<speak', 'SECRET', '</speak'],
      },
    ];

    for (const { input, expected, forbiddenTokens } of cases) {
      let prev = '';
      for (let len = 1; len <= input.length; len++) {
        const streamed = stripProtocolTagsStreaming(input.slice(0, len));
        for (const token of forbiddenTokens) {
          expect(streamed, `leaked "${ token }" at prefix len=${ len }: ${ JSON.stringify(input.slice(0, len)) }`).not.toContain(token);
        }
        expect(streamed.length >= prev.length && streamed.startsWith(prev), `stream shrank at len=${ len }: ${ JSON.stringify(prev) } -> ${ JSON.stringify(streamed) }`).toBe(true);
        prev = streamed;
      }
      expect(stripProtocolTagsStreaming(input)).toBe(expected);
    }

    // Leading formatted AGENT_DONE with an unclosed fence followed by real <citations> holds back <citations> cleanly.
    const formattedUnclosedCitations = '<AGENT_DONE>\n**Summary** uses `x`:\n\n```js\nconst a = 1;\n\n<citations><source num="1" title="SECRET" origin="repo" /></citations>\n</AGENT_DONE>';
    for (let len = 1; len <= formattedUnclosedCitations.length; len++) {
      const streamed = stripProtocolTagsStreaming(formattedUnclosedCitations.slice(0, len));
      expect(streamed, `leaked citations at len=${ len }`).not.toContain('<citations');
      expect(streamed, `leaked source at len=${ len }`).not.toContain('SECRET');
    }
    expect(stripProtocolTagsStreaming(formattedUnclosedCitations)).toBe('**Summary** uses `x`:\n\n```js\nconst a = 1;');

    // Real unquoted <overheard> outside an open fence inside leading formatted AGENT_DONE still fails closed.
    const formattedWithRealOverheard = '<AGENT_DONE>\n**Summary** uses `x`.\n\n**Next** ok.\n\n<overheard>PRIVATE</overheard>\n</AGENT_DONE>';
    expect(stripProtocolTagsStreaming(formattedWithRealOverheard)).toBe('');
    expect(stripProtocolTagsForUi(formattedWithRealOverheard)).toBe('');
  });

  it('detects overheard protocol turns across F1 and F2 fence-parity shapes without false positives on quoted docs (F4)', () => {
    // risk: overheard turns containing broken fences could evade isOverheardProtocolTurn and fail silent-turn suppression.
    expect(isOverheardProtocolTurn('<overheard>\nSECRET note\n```\nx\n</overheard>\n```')).toBe(true);
    expect(isOverheardProtocolTurn('KEEP\n```\ncode\n<overheard>\nSECRET\n```js\nSECRET2\n```\n</overheard>')).toBe(true);
    expect(isOverheardProtocolTurn('We mention `<overheard>` in docs.')).toBe(false);
    expect(isOverheardProtocolTurn('Opener:\n```xml\n<overheard>\n```\n</overheard>')).toBe(false);
  });

  it('streams leading formatted AGENT_DONE replies with inline closing tags and fenced wrappers with zero 1-2 char shrinks (F5)', () => {
    // risk: partial `</` inside inline closing inner tags or lone `<` before `</AGENT_DONE>` caused 1-2 char stream shrinks.
    const cases = [
      {
        input:    '<AGENT_DONE>\n**Result**\n\nUse `foo` here.\n\nClose it with `</STATUS_REPORT>` and continue.\n</AGENT_DONE>',
        expected: '**Result**\n\nUse `foo` here.\n\nClose it with `</STATUS_REPORT>` and continue.',
      },
      {
        input:    '<AGENT_DONE>\n**Title** uses `x`.\n\n```xml\n<AGENT_CONTINUE>\n<STATUS_REPORT>hi</STATUS_REPORT>\n</AGENT_CONTINUE>\n```\n\n**Done** ok.\n</AGENT_DONE>',
        expected: '**Title** uses `x`.\n\n```xml\n<AGENT_CONTINUE>\n<STATUS_REPORT>hi</STATUS_REPORT>\n</AGENT_CONTINUE>\n```\n\n**Done** ok.',
      },
    ];

    for (const { input, expected } of cases) {
      let prev = '';
      for (let len = 1; len <= input.length; len++) {
        const streamed = stripProtocolTagsStreaming(input.slice(0, len));
        expect(streamed.length >= prev.length && streamed.startsWith(prev), `stream shrank at len=${ len }: ${ JSON.stringify(prev) } -> ${ JSON.stringify(streamed) }`).toBe(true);
        prev = streamed;
      }
      expect(stripProtocolTagsStreaming(input)).toBe(expected);
      expect(stripProtocolTagsForUi(input)).toBe(expected);
    }
  });

  it('strips unclosed answer fences closed by a fence line inside a real wrapper body across tags and fence styles (N1)', () => {
    // risk: treating every closed_fence without a following open fence or nested info-string opener as documentation leaked real wrappers when an unclosed answer fence paired with a fence line inside the wrapper body.
    const cases: {
      input:        string;
      expectedRaw:  string;
      expectedUi:   string;
      isOverheard?: boolean;
    }[] = [
      {
        input:       'Here:\n```js\nconst a = 1;\n<AGENT_DONE>\nSECRET\n```\n</AGENT_DONE>',
        expectedRaw: 'Here:\n```js\nconst a = 1;\n',
        expectedUi:  'Here:\n```js\nconst a = 1;',
      },
      {
        input:       'Here:\n```\ncode\n\n<overheard>\nSECRET note\n```\nSECRET more\n</overheard>',
        expectedRaw: 'Here:\n```\ncode\n\n',
        expectedUi:  'Here:\n```\ncode',
        isOverheard: true,
      },
      {
        input:       'Intro\n```sh\nls\n<speak>SECRET spoken\n```\n</speak>',
        expectedRaw: 'Intro\n```sh\nls\n',
        expectedUi:  'Intro\n```sh\nls',
      },
      {
        input:       'Here:\n```js\nconst a = 1;\n<AGENT_BLOCKED>\n<BLOCKER_REASON>SECRET</BLOCKER_REASON>\n```\n</AGENT_BLOCKED>',
        expectedRaw: 'Here:\n```js\nconst a = 1;\n',
        expectedUi:  'Here:\n```js\nconst a = 1;',
      },
      {
        input:       'Here:\n```js\nconst a = 1;\n<citations>\n<source num="1" title="SECRET" origin="repo" />\n```\n</citations>',
        expectedRaw: 'Here:\n```js\nconst a = 1;\n',
        expectedUi:  'Here:\n```js\nconst a = 1;',
      },
      {
        input:       'Here:\n~~~js\nconst a = 1;\n<AGENT_DONE>\nSECRET\n~~~\n</AGENT_DONE>',
        expectedRaw: 'Here:\n~~~js\nconst a = 1;\n',
        expectedUi:  'Here:\n~~~js\nconst a = 1;',
      },
    ];

    for (const { input, expectedRaw, expectedUi, isOverheard } of cases) {
      expect(stripProtocolTags(input), `stripProtocolTags failed for ${ JSON.stringify(input) }`).toBe(expectedRaw);
      expect(stripProtocolTagsForUi(input), `stripProtocolTagsForUi failed for ${ JSON.stringify(input) }`).toBe(expectedUi);
      expect(stripProtocolTagsStreaming(input), `stripProtocolTagsStreaming failed for ${ JSON.stringify(input) }`).toBe(expectedUi);
      if (isOverheard) {
        expect(isOverheardProtocolTurn(input)).toBe(true);
      }
    }
  });

  it('streams fenced code blocks with trailing code after an inner wrapper monotonically without mid-stream rewrites (N2)', () => {
    // risk: failing to hold back the full tail after streamingOpenHoldback caused mid-stream rewrites when code followed an inner wrapper inside an open fence.
    const cases = [
      'D:\n```xml\n<AGENT_DONE>\nx\n</AGENT_DONE>\nmore code\n```\nafter',
      'D:\n```\n<!-- c -->\n<AGENT_DONE>text</AGENT_DONE>\nmore\n```\nafter',
    ];

    for (const s of cases) {
      let prev = '';
      for (let len = 1; len <= s.length; len++) {
        const streamed = stripProtocolTagsStreaming(s.slice(0, len));
        expect(s.startsWith(streamed), `non-prefix output at len=${ len }: ${ JSON.stringify(streamed) }`).toBe(true);
        expect(streamed.length >= prev.length && streamed.startsWith(prev), `stream shrank at len=${ len }: ${ JSON.stringify(prev) } -> ${ JSON.stringify(streamed) }`).toBe(true);
        prev = streamed;
      }
      expect(stripProtocolTagsStreaming(s)).toBe(s);
      expect(stripProtocolTags(s)).toBe(s);
      expect(stripProtocolTagsForUi(s)).toBe(s);
    }
  });

  it('streams 4+ char fenced code blocks containing wrappers monotonically without 3-char partial closer flickers (N3)', () => {
    // risk: continuing code-range scanning after streamingOpenHoldback misparsed a 3-char partial closer inside a 4-char fence as a new fence and flickered.
    const cases = [
      'D:\n````md\n<AGENT_DONE>\nb\n</AGENT_DONE>\n````\nafter',
      'D:\n~~~~md\n<AGENT_DONE>\nb\n</AGENT_DONE>\n~~~~\nafter',
    ];

    for (const s of cases) {
      let prev = '';
      for (let len = 1; len <= s.length; len++) {
        const streamed = stripProtocolTagsStreaming(s.slice(0, len));
        expect(s.startsWith(streamed), `non-prefix output at len=${ len }: ${ JSON.stringify(streamed) }`).toBe(true);
        expect(streamed.length >= prev.length && streamed.startsWith(prev), `stream shrank at len=${ len }: ${ JSON.stringify(prev) } -> ${ JSON.stringify(streamed) }`).toBe(true);
        prev = streamed;
      }
      expect(stripProtocolTagsStreaming(s)).toBe(s);
      expect(stripProtocolTags(s)).toBe(s);
      expect(stripProtocolTagsForUi(s)).toBe(s);
    }
  });

  it('streams two-block bare fence tag mentions monotonically without mid-stream collapse (N4)', () => {
    // risk: a bare second open fence containing </AGENT_DONE> caused hasFollowingOpenFence to unmask the first pure fenced <AGENT_DONE> mention mid-stream.
    const cases = [
      'B1:\n~~~\n<AGENT_DONE>\n~~~\nB2:\n~~~\n</AGENT_DONE>\n~~~\nAfter.',
      'B1:\n```\n<AGENT_DONE>\n```\nB2:\n```\n</AGENT_DONE>\n```\nAfter.',
    ];

    for (const s of cases) {
      let prev = '';
      for (let len = 1; len <= s.length; len++) {
        const streamed = stripProtocolTagsStreaming(s.slice(0, len));
        expect(s.startsWith(streamed), `non-prefix output at len=${ len }: ${ JSON.stringify(streamed) }`).toBe(true);
        expect(streamed.length >= prev.length && streamed.startsWith(prev), `stream shrank at len=${ len }: ${ JSON.stringify(prev) } -> ${ JSON.stringify(streamed) }`).toBe(true);
        prev = streamed;
      }
      expect(stripProtocolTagsStreaming(s)).toBe(s);
      expect(stripProtocolTags(s)).toBe(s);
      expect(stripProtocolTagsForUi(s)).toBe(s);
    }
  });

  it('never leaks wrapper body during streaming when </AGENT_DONE> is glued directly to a closing fence line inside a leading <AGENT_DONE> (N5)', () => {
    // risk: a closing fence line glued to </AGENT_DONE> paired with a later stray fence, hiding </AGENT_DONE> during streaming and letting unwrapFormattedDoneReply absorb formatting after the wrapper.
    const n5 = '<AGENT_DONE>SECRET\n~~~\nSECRETc\n~~~</AGENT_DONE>\n\nDOC:\n```\n<citations>\nx\n</citations>\n```\n\n~~~\nstray code\n\n**Bold** and `code`.';

    for (let len = 1; len <= n5.length; len++) {
      const streamed = stripProtocolTagsStreaming(n5.slice(0, len));
      for (const token of ['SECRET', 'SECRETc', '</AGENT_DONE>']) {
        expect(streamed, `leaked "${ token }" at prefix len=${ len }: ${ JSON.stringify(n5.slice(0, len)) }`).not.toContain(token);
      }
    }

    const uiOut = stripProtocolTagsForUi(n5);
    expect(uiOut).not.toContain('SECRET');
    expect(uiOut).not.toContain('SECRETc');
    expect(uiOut).not.toContain('</AGENT_DONE>');
  });

  it('does not hold back JSX/HTML tags with attributes inside open code fences during streaming (N6)', () => {
    // risk: word-boundary matching in findOpenFenceStreamingHoldback froze streaming on JSX tags like <Citations items={x} />.
    const jsx = 'Example:\n```tsx\nreturn <Citations items={x} />;\nconst y = 2;';

    let prev = '';
    for (let len = 1; len <= jsx.length; len++) {
      const streamed = stripProtocolTagsStreaming(jsx.slice(0, len));
      expect(jsx.startsWith(streamed), `non-prefix output at len=${ len }: ${ JSON.stringify(streamed) }`).toBe(true);
      expect(streamed.length >= prev.length && streamed.startsWith(prev), `stream shrank at len=${ len }: ${ JSON.stringify(prev) } -> ${ JSON.stringify(streamed) }`).toBe(true);
      prev = streamed;
    }
    expect(stripProtocolTagsStreaming(jsx)).toBe(jsx);
    expect(stripProtocolTags(jsx)).toBe(jsx);
    expect(stripProtocolTagsForUi(jsx)).toBe(jsx);
  });

  it('never leaks a fenced-body wrapper followed by a second wrapper after an unclosed answer fence during streaming (NF1)', () => {
    // risk: streaming open-fence holdback skipped trailing closer unmasking on a bare open fence, leaving the first wrapper closer masked and leaking the first wrapper and its body.
    const completeCases = [
      'Answer:\n```js\ncode\n<AGENT_CONTINUE>\nSECRET a\n```\nSECRET b\n```\n</AGENT_CONTINUE>\n\n<AGENT_DONE>\nSECRET d\n</AGENT_DONE>',
      'Answer:\n```js\ncode\n<citations>\nSECRET a\n```\nSECRET b\n```\n</citations>\n\n<AGENT_DONE>\nSECRET d\n</AGENT_DONE>',
      'Answer:\n```js\ncode\n<speak>\nSECRET a\n```\nSECRET b\n```\n</speak>\n\n<AGENT_DONE>\nSECRET d\n</AGENT_DONE>',
    ];

    const forbiddenTokens = [
      'SECRET a',
      'SECRET b',
      'SECRET d',
      '<AGENT_CONTINUE',
      '</AGENT_CONTINUE',
      '<citations',
      '</citations',
      '<speak',
      '</speak',
      '<AGENT_DONE',
      '</AGENT_DONE',
    ];

    for (const input of completeCases) {
      const rawOut = stripProtocolTags(input);
      const uiOut = stripProtocolTagsForUi(input);
      const streamOut = stripProtocolTagsStreaming(input);

      expect(rawOut, `stripProtocolTags failed for ${ JSON.stringify(input) }`).toBe('Answer:\n```js\ncode\n\n\n');
      expect(uiOut, `stripProtocolTagsForUi failed for ${ JSON.stringify(input) }`).toBe('Answer:\n```js\ncode');
      expect(streamOut, `stripProtocolTagsStreaming failed for ${ JSON.stringify(input) }`).toBe('Answer:\n```js\ncode');

      for (const token of forbiddenTokens) {
        expect(rawOut).not.toContain(token);
        expect(uiOut).not.toContain(token);
        expect(streamOut).not.toContain(token);
      }
    }

    // Partial / still-streaming second wrapper variants must also strip the first wrapper cleanly with zero leak.
    const partialSecondWrapperCases = [
      'Answer:\n```js\ncode\n<AGENT_CONTINUE>\nSECRET a\n```\nSECRET b\n```\n</AGENT_CONTINUE>\n\n<AGENT_DONE>\nSECRET d',
      'Answer:\n```js\ncode\n<AGENT_CONTINUE>\nSECRET a\n```\nSECRET b\n```\n</AGENT_CONTINUE>\n\n<AGENT_DO',
      'Answer:\n```js\ncode\n<citations>\nSECRET a\n```\nSECRET b\n```\n</citations>\n\n<AGENT_DONE>\nSECRET d',
      'Answer:\n```js\ncode\n<speak>\nSECRET a\n```\nSECRET b\n```\n</speak>\n\n<AGENT_DONE>\nSECRET d',
    ];

    for (const input of partialSecondWrapperCases) {
      const streamOut = stripProtocolTagsStreaming(input);
      expect(streamOut, `partial streaming failed for ${ JSON.stringify(input) }`).toBe('Answer:\n```js\ncode');
      for (const token of forbiddenTokens) {
        expect(streamOut).not.toContain(token);
      }
    }
  });

  it('strips unclosed answer fences closed immediately after a wrapper opener when the wrapper body starts with a fenced block (NF3)', () => {
    // risk: checking !hasFenceBodyAfterOpener falsely exempted non-pure fences whose wrapper body started directly with a fence line, leaking the wrapper and secrets.
    const twoWrapperRepro = 'Answer:\n```js\ncode\n<AGENT_BLOCKED>\n```\nSECRET 1\n```\n</AGENT_BLOCKED>\n\n<AGENT_DONE>\n```\nSECRET 2\n```\n</AGENT_DONE>\n';
    const forbiddenTokens = [
      'SECRET 1',
      'SECRET 2',
      '<AGENT_BLOCKED',
      '</AGENT_BLOCKED',
      '<AGENT_DONE',
      '</AGENT_DONE',
      '<overheard',
      '</overheard',
    ];

    const rawOut = stripProtocolTags(twoWrapperRepro);
    const uiOut = stripProtocolTagsForUi(twoWrapperRepro);
    const streamOut = stripProtocolTagsStreaming(twoWrapperRepro);

    expect(rawOut).toBe('Answer:\n```js\ncode\n\n\n\n');
    expect(uiOut).toBe('Answer:\n```js\ncode');
    expect(streamOut).toBe('Answer:\n```js\ncode');
    for (const token of forbiddenTokens) {
      expect(rawOut).not.toContain(token);
      expect(uiOut).not.toContain(token);
      expect(streamOut).not.toContain(token);
    }

    // Single wrapper starting directly with an unclosed fence line right after the opener.
    const singleWrapperRepro = 'Answer:\n```js\ncode\n<AGENT_DONE>\n```\nSECRET 1\n</AGENT_DONE>';
    expect(stripProtocolTags(singleWrapperRepro)).toBe('Answer:\n```js\ncode\n');
    expect(stripProtocolTagsForUi(singleWrapperRepro)).toBe('Answer:\n```js\ncode');
    expect(stripProtocolTagsStreaming(singleWrapperRepro)).toBe('Answer:\n```js\ncode');

    // Overheard variant must also be detected as an overheard turn and stripped cleanly.
    const overheardRepro = 'Answer:\n```js\ncode\n<overheard>\n```\nSECRET 1\n```\n</overheard>\n\n<AGENT_DONE>\n```\nSECRET 2\n```\n</AGENT_DONE>\n';
    expect(isOverheardProtocolTurn(overheardRepro)).toBe(true);
    expect(stripProtocolTagsForUi(overheardRepro)).toBe('Answer:\n```js\ncode');
    expect(stripProtocolTagsStreaming(overheardRepro)).toBe('Answer:\n```js\ncode');
  });

  it('strips unclosed answer fences when the closing wrapper tag is glued to another protocol tag on the same line while preserving prose-embedded closers (NF4)', () => {
    // risk: isStandaloneLineAt rejected glued protocol tags like </AGENT_DONE><citations>, leaving the closed fence masked and leaking secrets.
    const cases: {
      input:           string;
      expectedRaw:     string;
      expectedUi:      string;
      forbiddenTokens: string[];
      isOverheard?:    boolean;
    }[] = [
      {
        input:           '```js\ncode\n<AGENT_DONE>\nSECRET 1\n```\nSECRET 2\n</AGENT_DONE><citations>\n<source num="1" title="SECRET 3" />\n</citations>',
        expectedRaw:     '```js\ncode\n',
        expectedUi:      '```js\ncode',
        forbiddenTokens: ['SECRET 1', 'SECRET 2', 'SECRET 3', '<AGENT_DONE', '</AGENT_DONE', '<citations', '</citations', '<source'],
      },
      {
        input:           '```js\ncode\n<overheard>\nSECRET 1\n```\nSECRET 2\n</overheard><AGENT_DONE>SECRET 3</AGENT_DONE>',
        expectedRaw:     '```js\ncode\n',
        expectedUi:      '```js\ncode',
        forbiddenTokens: ['SECRET 1', 'SECRET 2', 'SECRET 3', '<overheard', '</overheard', '<AGENT_DONE', '</AGENT_DONE'],
        isOverheard:     true,
      },
      {
        input:           '```js\ncode\n<overheard>\n<AGENT_DONE>\nSECRET 1\n```\nSECRET 2\n</AGENT_DONE></overheard>',
        expectedRaw:     '```js\ncode\n',
        expectedUi:      '```js\ncode',
        forbiddenTokens: ['SECRET 1', 'SECRET 2', '<overheard', '</overheard', '<AGENT_DONE', '</AGENT_DONE'],
        isOverheard:     true,
      },
    ];

    for (const { input, expectedRaw, expectedUi, forbiddenTokens, isOverheard } of cases) {
      const rawOut = stripProtocolTags(input);
      const uiOut = stripProtocolTagsForUi(input);
      const streamOut = stripProtocolTagsStreaming(input);

      expect(rawOut, `stripProtocolTags failed for ${ JSON.stringify(input) }`).toBe(expectedRaw);
      expect(uiOut, `stripProtocolTagsForUi failed for ${ JSON.stringify(input) }`).toBe(expectedUi);
      expect(streamOut, `stripProtocolTagsStreaming failed for ${ JSON.stringify(input) }`).toBe(expectedUi);
      for (const token of forbiddenTokens) {
        expect(rawOut).not.toContain(token);
        expect(uiOut).not.toContain(token);
        expect(streamOut).not.toContain(token);
      }
      if (isOverheard) {
        expect(isOverheardProtocolTurn(input)).toBe(true);
      }
    }

    // Prose-embedded closers must still stay 100% verbatim.
    const proseVerbatimCases = [
      'Opener:\n```xml\n<!-- wrapper -->\n<AGENT_DONE>\nsummary\n```\nAnd closer is </AGENT_DONE> in prose.',
      'Opener:\n```xml\n<!-- wrapper -->\n<AGENT_DONE>\nsummary\n```\n</AGENT_DONE> in prose.',
      'Opener:\n```xml\n<!-- wrapper -->\n<AGENT_DONE>\nsummary\n```\nAnd closer is </AGENT_DONE>',
    ];

    for (const input of proseVerbatimCases) {
      expect(stripProtocolTags(input), `stripProtocolTags mutated prose closer: ${ JSON.stringify(input) }`).toBe(input);
      expect(stripProtocolTagsForUi(input), `stripProtocolTagsForUi mutated prose closer: ${ JSON.stringify(input) }`).toBe(input);
      expect(stripProtocolTagsStreaming(input), `stripProtocolTagsStreaming mutated prose closer: ${ JSON.stringify(input) }`).toBe(input);
    }
  });
});

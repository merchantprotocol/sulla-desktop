// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import type { Message } from '../../models/Message';
import { asMessageId } from '../../types/chat';
import { ReplyTextSimilarity, RestatedReplyFilter } from './RestatedReplyFilter';
import { TranscriptReporting } from './toolGroups';

const reporting = new TranscriptReporting();
const filter = new RestatedReplyFilter();
const similarity = new ReplyTextSimilarity();

const ANSWER = 'The build failed because the lockfile pins an old version of the parser. ' +
  'I updated the lockfile, reran the checks, and everything passes now.';

function projectedIds(messages: readonly Message[], level: 'fatal' | 'info' | 'debug', runIsLive = false): string[] {
  return reporting.standardEntries(messages, level, () => true, [], runIsLive)
    .filter(entry => entry.kind === 'card')
    .map(entry => entry.sourceId);
}

function user(id: string, createdAt: number): Message {
  return { id: asMessageId(id), kind: 'user', createdAt, text: 'Why did the build fail?' };
}

function interim(id: string, createdAt: number, text: string): Message {
  return { id: asMessageId(id), kind: 'sulla', createdAt, text, replyDisposition: 'interim' };
}

function final(id: string, createdAt: number, text: string): Message {
  return { id: asMessageId(id), kind: 'sulla', createdAt, text, replyDisposition: 'final' };
}

const question: Message = {
  id: asMessageId('question'), kind: 'tool_question', createdAt: 250,
  questions: [{ question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] }], status: 'answered',
};

describe('ReplyTextSimilarity', () => {
  it('treats markdown, case and whitespace differences as the same text', () => {
    // risk: a cosmetic re-render of the same answer slips past the check and shows twice.
    expect(similarity.containedIn(`**The build failed** because\n\nthe lockfile pins an old version.`,
      'the build failed because the lockfile pins an `old` version.')).toBe(true);
  });

  it('never treats a negated answer as a restatement', () => {
    // risk: hiding "ready" when the final says "not ready" shows the user the wrong outcome.
    expect(similarity.containedIn('The deployment is ready.', 'The deployment is not ready.')).toBe(false);
    expect(similarity.containedIn('The deployment is not ready.', 'The deployment is ready.')).toBe(false);
  });

  it('only matches when the later text contains all of the earlier text', () => {
    // risk: an interim with information the final lacks disappears.
    expect(similarity.containedIn(`${ANSWER} Rollback is still needed.`, ANSWER)).toBe(false);
    expect(similarity.containedIn(ANSWER, `${ANSWER} I also opened PR #42.`)).toBe(true);
    expect(similarity.containedIn('Deploy', 'Deployment finished.')).toBe(false);
  });
});

describe('Standard/Detailed hide restated interim replies', () => {
  it.each(['info', 'debug'] as const)('hides an interim bubble the final answer restates exactly (%s)', level => {
    // risk: duplicate chat bubble — the same answer appears twice in one turn.
    const messages = [user('u', 100), interim('copy', 200, ANSWER), question, final('done', 300, `**${ANSWER}**`)];

    expect(projectedIds(messages, level)).toEqual(['u', 'question', 'done']);
  });

  it('hides an interim bubble when the final answer repeats all of it and adds more', () => {
    // risk: a restated answer with an added tail still shows twice.
    const messages = [user('u', 100), interim('copy', 200, ANSWER),
      final('done', 300, `${ANSWER} I also opened PR #42 with the fix.`)];

    expect(projectedIds(messages, 'info')).toEqual(['u', 'done']);
  });

  it('keeps an interim bubble that has text the final answer lacks', () => {
    // risk: lossy hiding drops a caveat that only the interim mentioned.
    const messages = [user('u', 100), interim('caveat', 200, `${ANSWER} Rollback is still needed on staging.`),
      final('done', 300, ANSWER)];

    expect(projectedIds(messages, 'info')).toEqual(['u', 'caveat', 'done']);
  });

  it('keeps an interim bubble the final answer contradicts', () => {
    // risk: the user sees only one side of a reversed conclusion and misses that it changed.
    const messages = [user('u', 100), interim('ready', 200, 'The deployment is ready.'),
      final('done', 300, 'The deployment is not ready.')];

    expect(projectedIds(messages, 'info')).toEqual(['u', 'ready', 'done']);
  });

  it('while the run is live, only collapses identical settled narration in the current turn', () => {
    // risk: bubbles of a running turn vanish or reshuffle before the turn has finished.
    const narration = 'Checking the deploy logs now.';
    const closed = [user('u1', 100), interim('old-copy', 200, ANSWER), final('old-done', 300, ANSWER)];
    const current: Message[] = [
      user('u2', 400), interim('first', 500, narration), interim('second', 600, narration),
      { id: asMessageId('live'), kind: 'streaming', createdAt: 700, startedAt: 700, text: narration },
    ];

    expect([...filter.hiddenIds([...closed, ...current], true)].sort()).toEqual(['first', 'old-copy']);
    expect(projectedIds([...closed, ...current], 'info', true)).toEqual(['u1', 'old-done', 'u2', 'second', 'live']);
  });

  it('keeps interim narration whose content differs from the final answer', () => {
    // risk: hiding real progress narration the user needs to follow the run.
    const messages = [user('u', 100), interim('narration', 200, 'I will inspect the CI logs first, then the lockfile.'),
      final('done', 300, ANSWER)];

    expect(projectedIds(messages, 'info')).toEqual(['u', 'narration', 'done']);
  });

  it('never hides a restated reply across a user message', () => {
    // risk: an answer from an earlier turn vanishes when the next turn repeats it.
    const messages = [user('u1', 100), interim('earlier', 200, ANSWER), user('u2', 300), final('done', 400, ANSWER)];

    expect(projectedIds(messages, 'info')).toEqual(['u1', 'earlier', 'u2', 'done']);
  });

  it('never hides the final, live streams, cards or tool rows', () => {
    // risk: an actionable card or the turn's answer disappears.
    const messages: Message[] = [
      user('u', 100),
      { id: asMessageId('tool'), kind: 'tool', createdAt: 150, tool: 'Shell', recordedToolName: 'exec', desc: 'run',
        status: 'ok', input: ANSWER, output: ANSWER },
      { ...question, createdAt: 160 },
      { id: asMessageId('html'), kind: 'html', createdAt: 170, html: `<p>${ANSWER}</p>` },
      { id: asMessageId('follow-up'), kind: 'sulla', createdAt: 180, text: ANSWER, replyDisposition: 'interim',
        decisionFollowUpId: 'decision-1' },
      final('done', 300, ANSWER),
      { id: asMessageId('live'), kind: 'streaming', createdAt: 400, startedAt: 400, text: ANSWER },
    ];

    expect(filter.hiddenIds(messages).size).toBe(0);
  });

  it('hides the earlier of two consecutive identical interim bubbles across a tool call', () => {
    // risk: the same narration re-streamed by each tool-loop iteration stacks up.
    const narration = 'Checking the deploy logs now.';
    const messages: Message[] = [
      user('u', 100), interim('first', 200, narration),
      { id: asMessageId('tool'), kind: 'tool', createdAt: 250, tool: 'Shell', recordedToolName: 'exec', desc: 'run', status: 'ok' },
      interim('second', 300, `${narration}\n`), interim('different', 400, 'Logs look clean.'),
    ];

    expect([...filter.hiddenIds(messages)]).toEqual(['first']);
  });

  it('leaves Brief unchanged', () => {
    // risk: the dedup alters which reply Brief chooses as the turn outcome.
    const messages = [user('u', 100), interim('copy', 200, ANSWER), final('done', 300, ANSWER)];

    expect(projectedIds(messages, 'fatal')).toEqual(['u', 'done']);
    expect(filter.hiddenIds(messages)).toEqual(new Set(['copy']));
  });
});

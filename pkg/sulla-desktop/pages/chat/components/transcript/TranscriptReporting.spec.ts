// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import type { DecisionRecord, DecisionRoute } from '@pkg/shared/decisions';
import type { Message, ToolQuestionMessage } from '../../models/Message';
import { asMessageId } from '../../types/chat';
import { TranscriptReporting } from './toolGroups';

const reporting = new TranscriptReporting();
const agentRoute: DecisionRoute = {
  authority: 'any',
  chain: [
    { threadId: 'parent-thread', channel: 'coding-manager', agentId: 'coding-manager', kind: 'agent' },
    { threadId: 'root-thread', channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
  ],
  holderIndex: 0,
  holderSince: 100,
  history: [],
};

function record(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id: 'decision-1',
    conversationId: 'worker-thread',
    channel: 'codex-sol-worker',
    title: 'Which implementation?',
    kind: 'question',
    status: 'pending',
    createdAt: 100,
    expiresAt: 10_000,
    questions: [{ question: 'Which implementation?', options: [{ label: 'A' }, { label: 'B' }] }],
    route: agentRoute,
    ...overrides,
  };
}

function message(overrides: Partial<ToolQuestionMessage> = {}): ToolQuestionMessage {
  return {
    id: asMessageId('question-card'),
    kind: 'tool_question',
    createdAt: 100,
    questionId: 'decision-1',
    questions: [{ question: 'Which implementation?', options: [{ label: 'A' }, { label: 'B' }] }],
    status: 'pending',
    ...overrides,
  };
}

function visible(question: ToolQuestionMessage, decision: DecisionRecord, level: 'fatal' | 'info' | 'debug'): boolean {
  return reporting.standardEntries([question], level, undefined, [decision]).some(entry => entry.sourceId === question.id);
}

describe('TranscriptReporting decision visibility', () => {
  it('keeps an open question held by a parent agent in Detailed only', () => {
    // risk: transcript leakage — agent-only questions must not appear in Brief or Standard.
    const question = message();
    const decision = record();

    expect(visible(question, decision, 'fatal')).toBe(false);
    expect(visible(question, decision, 'info')).toBe(false);
    expect(visible(question, decision, 'debug')).toBe(true);
  });

  it('keeps an agent answer inside the Detailed question card only', () => {
    // risk: transcript leakage — a parent-agent answer must not surface in human-facing views.
    const answer = { question: 'Which implementation?', selected: ['A'] };
    const question = message({ status: 'answered', answers: [answer] });
    const decision = record({ status: 'answered', attention: 'answered', answeredBy: { kind: 'agent', agentId: 'coding-manager' }, answers: [answer] });

    expect(visible(question, decision, 'fatal')).toBe(false);
    expect(visible(question, decision, 'info')).toBe(false);
    expect(visible(question, decision, 'debug')).toBe(true);
  });

  it('preserves human-routed questions while continuing to hide a parent-held question', () => {
    // risk: consent visibility — human decisions stay visible without exposing agent-only requests.
    const direct = record({ id: 'human-question', route: {
      authority: 'human',
      chain: [{ threadId: 'root-thread', channel: 'sulla-desktop', agentId: 'human', kind: 'human' }],
      holderIndex: 0,
      holderSince: 100,
      history: [],
    } });
    const directMessage = message({ id: asMessageId('human-question-card'), questionId: direct.id });
    const directAnswered = record({
      id: direct.id,
      route: direct.route,
      status: 'answered',
      attention: 'answered',
      answeredBy: { kind: 'human' },
      answers: [{ question: 'Which implementation?', selected: ['B'] }],
    });
    const agent = record();
    const agentMessage = message();

    for (const level of ['fatal', 'info', 'debug'] as const) {
      expect(visible(directMessage, direct, level)).toBe(true);
      expect(visible(directMessage, directAnswered, level)).toBe(true);
    }
    expect(visible(agentMessage, agent, 'fatal')).toBe(false);
    expect(visible(agentMessage, agent, 'info')).toBe(false);
  });

  it('makes a passed-up question visible at every level after hiding it while agent-held', () => {
    // risk: escalation — passing a question to the human must restore it to every view.
    const agentHeld = record();
    const passedUp = record({ route: {
      ...agentRoute,
      holderIndex: 1,
      history: [{ threadId: 'parent-thread', agentId: 'coding-manager', action: 'passed', at: 200 }],
    } });
    const humanAnswered = record({
      status: 'answered',
      attention: 'answered',
      answeredBy: { kind: 'human' },
      answers: [{ question: 'Which implementation?', selected: ['B'] }],
      route: passedUp.route,
    });
    const question = message();

    expect(visible(question, agentHeld, 'fatal')).toBe(false);
    expect(visible(question, agentHeld, 'info')).toBe(false);
    for (const level of ['fatal', 'info', 'debug'] as const) {
      expect(visible(question, passedUp, level)).toBe(true);
      expect(visible(question, humanAnswered, level)).toBe(true);
    }
  });

  it('keeps debug-only entries out of Detailed’s shared Standard projection', () => {
    // risk: projection duplication — Detailed must not pull debug-only rows into the shared Standard entries.
    const debugOnlyEntry: Message = {
      id: asMessageId('debug-only-memory'),
      kind: 'memory',
      createdAt: 100,
      action: 'saved',
      memId: 'memory-1',
      summary: 'Saved a debug-only memory.',
    };

    expect(reporting.standardEntries([debugOnlyEntry], 'debug')).toEqual([]);
  });
});

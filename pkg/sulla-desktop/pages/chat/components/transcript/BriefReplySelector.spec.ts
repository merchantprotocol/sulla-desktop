// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import type { Message } from '../../models/Message';
import { asMessageId } from '../../types/chat';
import { TranscriptReporting } from './toolGroups';

const reporting = new TranscriptReporting();

function projectedIds(messages: readonly Message[], level: 'fatal' | 'info'): string[] {
  return reporting.standardEntries(messages, level, () => true).map(entry => entry.sourceId);
}

describe('Brief reply selection', () => {
  it.each(['Claude', 'Codex'] as const)('shows the %s turn’s final reply but not completed narration in Brief', provider => {
    // risk: user misses the outcome because brief narration leaks into the catch-up view.
    const prefix = provider.toLowerCase();
    const messages = [
      { id: asMessageId(`${prefix}-user`), kind: 'user', createdAt: 100, text: 'Please check this.' },
      { id: asMessageId(`${prefix}-narration-1`), kind: 'sulla', createdAt: 200, text: 'I’ll inspect the relevant code.' },
      { id: asMessageId(`${prefix}-narration-2`), kind: 'sulla', createdAt: 300, text: 'The tests are ready to run.' },
      { id: asMessageId(`${prefix}-done`), kind: 'sulla', createdAt: 400, text: '<AGENT_DONE>Checks passed.</AGENT_DONE>',
        ...(provider === 'Claude' ? { agentReporting: 'brief' as const } : { replyDisposition: 'final' as const }),
        replyStreamId: `${prefix}-stream` },
    ] satisfies Message[];

    expect(projectedIds(messages, 'fatal')).toEqual([`${prefix}-user`, `${prefix}-done`]);
    expect(projectedIds(messages, 'info')).toEqual(messages.map(message => message.id));
  });

  it('keeps a tagged HTML summary reply visible without exposing preceding narration', () => {
    // risk: a final HTML response is dropped or an essential HTML narration bubble leaks into Brief.
    const messages = [
      { id: asMessageId('user'), kind: 'user', createdAt: 100, text: 'Summarize this.' },
      { id: asMessageId('html-narration'), kind: 'sulla', createdAt: 200, text: 'I am preparing the summary.' },
      { id: asMessageId('html-summary'), kind: 'html', createdAt: 300, html: '<p>DONE: summary ready.</p>', agentReporting: 'brief' },
    ] satisfies Message[];

    expect(projectedIds(messages, 'fatal')).toEqual(['user', 'html-summary']);
    expect(projectedIds(messages, 'info')).toEqual(messages.map(message => message.id));
  });

  it('keeps blocked outcomes, pending decisions, delivered files, and errors visible in Brief', () => {
    // risk: hiding a reply must not hide a blocker or an action the human needs to take.
    const messages = [
      { id: asMessageId('user'), kind: 'user', createdAt: 100, text: 'Do the work.' },
      { id: asMessageId('narration'), kind: 'sulla', createdAt: 200, text: 'I am checking the last detail.', agentReporting: 'standard' },
      { id: asMessageId('blocked'), kind: 'sulla', createdAt: 300, text: '<AGENT_BLOCKED>Need your choice.</AGENT_BLOCKED>', agentReporting: 'brief' },
      { id: asMessageId('approval'), kind: 'tool_approval', createdAt: 400, reason: 'Write the requested file.', command: 'write file', decision: 'pending' },
      { id: asMessageId('question'), kind: 'tool_question', createdAt: 500, questions: [{ question: 'Which option?', options: [{ label: 'A' }, { label: 'B' }] }], status: 'pending' },
      { id: asMessageId('result'), kind: 'proactive', createdAt: 600, headline: 'Result', body: '',
        result: { items: [{ jobId: 'job', taskIndex: 0, threadId: 'child', label: 'Worker', status: 'completed',
          endedAt: 600, purpose: 'review', verdict: 'Needs review', tone: 'warning', outcome: 'Review this result', report: 'Details' }] } } as unknown as Message,
      { id: asMessageId('file'), kind: 'inline_file_reference', createdAt: 700, fileId: 'file-id', collectionId: 'collection-id', toolCallId: 'tool-id', threadId: 'thread-id' },
      { id: asMessageId('error'), kind: 'error', createdAt: 800, text: 'The operation failed.' },
      { id: asMessageId('terminal-error'), kind: 'sulla', createdAt: 900, text: 'Agent error: provider stopped.', terminalRunError: true, agentReporting: 'standard' },
    ] satisfies Message[];

    expect(projectedIds(messages, 'fatal')).toEqual([
      'user', 'blocked', 'approval', 'question', 'result', 'file', 'error', 'terminal-error',
    ]);
  });

  it('hides live streams and stopped interim text until an error or terminal result arrives', () => {
    // risk: partial or failed output flashes as if it were the final answer in Brief.
    const messages = [
      { id: asMessageId('user'), kind: 'user', createdAt: 100, text: 'Run this.' },
      { id: asMessageId('live'), kind: 'streaming', createdAt: 200, startedAt: 200, text: 'Still running…', agentReporting: 'brief' },
      { id: asMessageId('live-follow-up'), kind: 'streaming', createdAt: 250, startedAt: 250, text: 'Partial decision.', decisionFollowUpId: 'decision-1' },
      { id: asMessageId('stopped'), kind: 'sulla', createdAt: 300, text: 'Partial output before Stop.', replyDisposition: 'interim' },
      { id: asMessageId('failure'), kind: 'error', createdAt: 400, text: 'The run stopped unexpectedly.' },
    ] satisfies Message[];

    expect(projectedIds(messages, 'fatal')).toEqual(['user', 'failure']);
    expect(projectedIds(messages, 'info')).toEqual(messages.map(message => message.id));
  });

  it('uses the last untagged reply in each legacy turn without blanking old chats', () => {
    // risk: a new Brief filter makes historical conversations appear empty.
    const messages = [
      { id: asMessageId('user-one'), kind: 'user', createdAt: 100, text: 'First request.' },
      { id: asMessageId('legacy-one-a'), kind: 'sulla', createdAt: 200, text: 'First narration.' },
      { id: asMessageId('legacy-one-b'), kind: 'sulla', createdAt: 300, text: 'First final reply.' },
      { id: asMessageId('user-two'), kind: 'user', createdAt: 400, text: 'Second request.' },
      { id: asMessageId('legacy-two-a'), kind: 'html', createdAt: 500, html: '<p>Second narration.</p>' },
      { id: asMessageId('legacy-two-b'), kind: 'sulla', createdAt: 600, text: 'Second final reply.' },
    ] satisfies Message[];

    expect(projectedIds(messages, 'fatal')).toEqual(['user-one', 'legacy-one-b', 'user-two', 'legacy-two-b']);
    expect(projectedIds(messages, 'info')).toEqual(messages.map(message => message.id));
  });

  it('handles a long turn without losing the final reply', () => {
    // risk: large legacy turns leak dozens of narration bubbles or lose their outcome.
    const narration = Array.from({ length: 24 }, (_, index) => ({
      id: asMessageId(`narration-${index}`), kind: 'sulla' as const, createdAt: 200 + index,
      text: `Progress line ${index}.`,
    }));
    const messages = [
      { id: asMessageId('user'), kind: 'user', createdAt: 100, text: 'Please finish.' },
      ...narration,
      { id: asMessageId('final'), kind: 'sulla', createdAt: 500, text: 'Finished.', agentReporting: 'brief' as const },
    ] satisfies Message[];

    expect(projectedIds(messages, 'fatal')).toEqual(['user', 'final']);
    expect(projectedIds(messages, 'info')).toHaveLength(26);
  });
});

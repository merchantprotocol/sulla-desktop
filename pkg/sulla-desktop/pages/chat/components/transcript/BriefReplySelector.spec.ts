// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import type { Message } from '../../models/Message';
import { asMessageId } from '../../types/chat';
import { TranscriptReporting } from './toolGroups';

const reporting = new TranscriptReporting();

function projectedIds(messages: readonly Message[], level: 'fatal' | 'info', runIsLive = false): string[] {
  return reporting.standardEntries(messages, level, () => true, [], runIsLive).map(entry => entry.sourceId);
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

  const wakeMessages = {
    'sub-agent result': { id: asMessageId('wake'), kind: 'subagent_exchange', createdAt: 300, direction: 'from_agent',
      agentId: 'opus-worker', label: 'Worker', summary: 'Worker finished', detail: 'Result.', status: 'done', jobId: 'job-1' },
    'channel message': { id: asMessageId('wake'), kind: 'channel', createdAt: 300, agent: 'heartbeat', channel: 'heartbeat',
      text: 'Status check.' },
  } satisfies Record<string, Message>;

  it.each(Object.keys(wakeMessages) as (keyof typeof wakeMessages)[])('shows both summaries when a %s wakes the agent after its DONE reply', wake => {
    // risk: the woken turn's outcome is swallowed by the earlier turn's qualifying reply.
    const messages = [
      { id: asMessageId('user'), kind: 'user', createdAt: 100, text: 'Start the worker.' },
      { id: asMessageId('first-done'), kind: 'sulla', createdAt: 200, text: 'Worker started.', agentReporting: 'brief' },
      wakeMessages[wake],
      { id: asMessageId('woken-narration'), kind: 'sulla', createdAt: 400, text: 'Reviewing the worker result.' },
      { id: asMessageId('second-done'), kind: 'sulla', createdAt: 500, text: 'The worker result is merged.' },
    ] satisfies Message[];

    const brief = projectedIds(messages, 'fatal');
    expect(brief).toEqual(expect.arrayContaining(['first-done', 'second-done']));
    expect(brief).not.toContain('woken-narration');
  });

  it('does not split an unfinished turn at a sub-agent result delivered mid-turn', () => {
    // risk: narration before a synchronous spawn leaks into Brief as a fake outcome.
    const messages = [
      { id: asMessageId('user'), kind: 'user', createdAt: 100, text: 'Run the worker.' },
      { id: asMessageId('narration'), kind: 'sulla', createdAt: 200, text: 'Launching the worker now.' },
      wakeMessages['sub-agent result'],
      { id: asMessageId('summary'), kind: 'sulla', createdAt: 400, text: 'The worker finished cleanly.' },
    ] satisfies Message[];

    const brief = projectedIds(messages, 'fatal');
    expect(brief).toContain('summary');
    expect(brief).not.toContain('narration');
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

  it('falls back per turn when a tagged CONTINUE reply precedes an untagged final answer', () => {
    // risk: an earlier reporting tag must not suppress a later non-streamed final reply.
    const messages = [
      { id: asMessageId('user'), kind: 'user', createdAt: 100, text: 'Please continue.' },
      { id: asMessageId('continue'), kind: 'sulla', createdAt: 200, text: 'I will keep working.', agentReporting: 'standard' },
      { id: asMessageId('plain-final'), kind: 'sulla', createdAt: 300, text: 'The work is complete.' },
    ] satisfies Message[];

    expect(projectedIds(messages, 'fatal')).toEqual(['user', 'plain-final']);
  });

  it('does not let a hidden decision follow-up replace the last normal legacy reply', () => {
    // risk: a follow-up card projected at info level must not leave an old Brief turn without its answer.
    const messages = [
      { id: asMessageId('user'), kind: 'user', createdAt: 100, text: 'Review this.' },
      { id: asMessageId('plan'), kind: 'sulla', createdAt: 200, text: 'Here is the plan.' },
      { id: asMessageId('follow-up'), kind: 'sulla', createdAt: 300, text: 'I recorded your choice.', decisionFollowUpId: 'question-1' },
    ] satisfies Message[];

    expect(projectedIds(messages, 'fatal')).toEqual(['user', 'plan']);
  });

  it('splits legacy replies at persisted heartbeat wake markers', () => {
    // risk: heartbeat-driven answers in old chats disappear when no user message starts the run.
    const messages = [
      { id: asMessageId('user'), kind: 'user', createdAt: 100, text: 'Start watching.' },
      { id: asMessageId('before-wake'), kind: 'sulla', createdAt: 200, text: 'I started watching.' },
      { id: asMessageId('heartbeat'), kind: 'heartbeat', createdAt: 300, text: 'Wake' } as unknown as Message,
      { id: asMessageId('after-wake'), kind: 'sulla', createdAt: 400, text: 'The scheduled check is complete.' },
    ] satisfies Message[];

    expect(projectedIds(messages, 'fatal')).toEqual(['user', 'before-wake', 'after-wake']);
  });

  it('does not mistake distinct provider stream ids for separate legacy runs', () => {
    // risk: each tool-loop provider call has its own stream id, so splitting on it leaks narration.
    const messages = [
      { id: asMessageId('user'), kind: 'user', createdAt: 100, text: 'Check this.' },
      { id: asMessageId('tool-call-narration'), kind: 'sulla', createdAt: 200, text: 'I am checking the first file.', replyStreamId: 'provider-call-1' },
      { id: asMessageId('final'), kind: 'sulla', createdAt: 300, text: 'The check is complete.', replyStreamId: 'provider-call-2' },
    ] satisfies Message[];

    expect(projectedIds(messages, 'fatal')).toEqual(['user', 'final']);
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

  it('hides live streams and interim text while another stream is active, but keeps errors visible', () => {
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

  it('keeps narration hidden while live, then shows a stopped interim reply once its turn closes', () => {
    // risk: a Stop without an error card must not leave Brief blank after the stream has ended.
    const user = { id: asMessageId('user'), kind: 'user', createdAt: 100, text: 'Run this.' } as const;
    const stopped = { id: asMessageId('stopped'), kind: 'sulla', createdAt: 200,
      text: 'Partial output before Stop.', replyDisposition: 'interim' } as const;
    const live = { id: asMessageId('live'), kind: 'streaming', createdAt: 300, startedAt: 300, text: 'Still running…' } as const;

    expect(projectedIds([user, stopped, live], 'fatal')).toEqual(['user']);
    expect(projectedIds([user, stopped], 'fatal', true)).toEqual(['user']);
    expect(projectedIds([user, stopped], 'fatal')).toEqual(['user', 'stopped']);

    const failed = { id: asMessageId('failed'), kind: 'sulla', createdAt: 400,
      text: 'Partial output before the provider failed.', replyDisposition: 'interim' } as const;
    expect(projectedIds([user, failed], 'fatal')).toEqual(['user', 'failed']);

    const nextTurn = { id: asMessageId('next-user'), kind: 'user', createdAt: 500, text: 'Try again.' } as const;
    expect(projectedIds([user, stopped, nextTurn, live], 'fatal', true)).toEqual(['user', 'stopped', 'next-user']);
  });

  it('uses the last normal reply in each legacy turn without blanking old chats', () => {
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

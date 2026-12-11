// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Message } from '@pkg/pages/chat/models/Message';
import type { RunState } from '@pkg/pages/chat/models/RunState';
import type { MessageId } from '@pkg/pages/chat/types/chat';
import { TypingIndicatorState } from '@pkg/pages/chat/components/transcript/TypingIndicatorState';
import {
  TypingIndicatorInputBuilder,
  type TypingIndicatorAgentSource,
  type TypingIndicatorSource,
} from '@pkg/pages/chat/components/transcript/TypingIndicatorInputBuilder';

class TypingSourceFixture {
  readonly builder = new TypingIndicatorInputBuilder();
  readonly start = 1_700_000_000_000;

  thinking(): RunState {
    return { phase: 'thinking', startedAt: this.start, messageId: 'reply' as MessageId };
  }

  user(id: string, at = this.start): Message {
    return { id: id as MessageId, kind: 'user', text: 'Go', createdAt: at } as Message;
  }

  streaming(text: string): Message {
    return { id: 'stream' as MessageId, kind: 'streaming', text, createdAt: this.start + 1 } as Message;
  }

  reply(replyDisposition?: 'interim' | 'final'): Message {
    return { id: 'reply' as MessageId, kind: 'sulla', text: 'Done', model: '', createdAt: this.start + 2, ...(replyDisposition ? { replyDisposition } : {}) } as Message;
  }

  streamingRun(): RunState {
    return { phase: 'streaming', startedAt: this.start, messageId: 'reply' as MessageId };
  }

  agent(overrides: Partial<TypingIndicatorAgentSource['row']> = {}, state: TypingIndicatorAgentSource['state'] = 'working'): TypingIndicatorAgentSource {
    return {
      state, initials: 'WK', agentId: 'worker', lane: 'Worker',
      row: { key: 'worker:0', lastActivityAt: new Date(this.start).toISOString(), lastCheckinAt: null, toolInFlight: null, ...overrides },
    };
  }

  source(overrides: Partial<TypingIndicatorSource> = {}): TypingIndicatorSource {
    return {
      threadId: 'thread-a', threadUpdatedAt: this.start, reportingLevel: 'info', runState: this.thinking(), remoteRunning: false,
      messages: [this.user('u1')], agents: [], waiting: false, retryAvailable: true, ...overrides,
    };
  }
}

describe('TypingIndicatorInputBuilder', () => {
  afterEach(() => vi.useRealTimers());

  // risk: false stall — every real event (a token, a tool change, an agent check-in) must change the activity key.
  it('changes the activity key for real events and keeps it for unchanged state', () => {
    const fixture = new TypingSourceFixture();
    const base = fixture.builder.build(fixture.source({ messages: [fixture.user('u1'), fixture.streaming('Hel')] }));

    expect(fixture.builder.build(fixture.source({ messages: [fixture.user('u1'), fixture.streaming('Hel')] })).activityKey).toBe(base.activityKey);
    expect(fixture.builder.build(fixture.source({ messages: [fixture.user('u1'), fixture.streaming('Hello')] })).activityKey).not.toBe(base.activityKey);
    expect(fixture.builder.build(fixture.source({
      messages: [fixture.user('u1'), fixture.streaming('Hel')],
      agents: [fixture.agent({ toolInFlight: { name: 'exec', since: new Date(fixture.start + 5).toISOString() } })],
    })).activityKey).not.toBe(base.activityKey);
    expect(fixture.builder.build(fixture.source({ messages: [fixture.user('u1'), fixture.streaming('Hel')], remoteRunning: true })).activityKey)
      .not.toBe(base.activityKey);
  });

  // risk: wrong turn — only messages after the latest user message decide streaming and the final reply.
  it('reads streaming and the final reply from the current turn only', () => {
    const fixture = new TypingSourceFixture();
    const previousTurn = [fixture.user('u0', fixture.start - 10), fixture.streaming('Left over from the last turn')];

    const fresh = fixture.builder.build(fixture.source({ runState: { phase: 'idle' }, messages: [...previousTurn, fixture.user('u1')] }));
    expect(fresh.finalReply).toBe(false);
    expect(fresh.assistantStreaming).toBe(false);

    const answered = fixture.builder.build(fixture.source({ runState: { phase: 'idle' }, messages: [fixture.user('u1'), fixture.reply()] }));
    expect(answered.finalReply).toBe(true);

    const remote = fixture.builder.build(fixture.source({ runState: { phase: 'idle' }, remoteRunning: true, messages: [fixture.user('u1'), fixture.reply()] }));
    expect(remote.finalReply).toBe(false);
  });

  // risk: stale timing — the newest run, thread or agent timestamp drives the stall clock.
  it('uses the newest source timestamp as the activity time', () => {
    const fixture = new TypingSourceFixture();
    const input = fixture.builder.build(fixture.source({
      agents: [fixture.agent({ lastCheckinAt: new Date(fixture.start + 9_000).toISOString() })],
    }));
    expect(input.activityAt).toBe(fixture.start + 9_000);
    expect(input.agents).toEqual([expect.objectContaining({ key: 'worker:0', name: 'worker', state: 'working' })]);
  });

  it('derives an active tool from a running tool card and stalls it only after the tool quiet window', () => {
    vi.useFakeTimers();
    const fixture = new TypingSourceFixture();
    vi.setSystemTime(fixture.start);
    const tool = {
      id: 'running-tool' as MessageId, kind: 'tool', createdAt: fixture.start,
      tool: 'mcp__filesystem__read', recordedToolName: 'read_file', status: 'running',
    } as Message;
    const input = fixture.builder.build(fixture.source({
      runState: { phase: 'thinking', startedAt: fixture.start - 2, messageId: 'reply' as MessageId },
      threadUpdatedAt: fixture.start - 1,
      messages: [fixture.user('u1'), tool],
    }));
    const state = new TypingIndicatorState();

    expect(input.activeToolName).toBe('read_file');
    expect(input.activityAt).toBe(fixture.start);
    expect(input.activitySource).toBe('tool_start');
    state.update(input);
    expect(state.state.kind).toBe('tool');
    expect(state.state.toolName).toBe('read_file');

    vi.advanceTimersByTime(TypingIndicatorState.toolStalledAfterMs - 1);
    expect(state.state.kind).toBe('tool');
    vi.advanceTimersByTime(1);
    expect(state.state).toMatchObject({ kind: 'stalled', toolName: 'read_file', stalledPhase: 'tool' });

    const secondTool = { ...tool, id: 'running-tool-b', createdAt: Date.now(), recordedToolName: 'write_file' } as Message;
    const next = fixture.builder.build(fixture.source({ messages: [fixture.user('u1'), secondTool] }));
    expect(next.activityKey).not.toBe(input.activityKey);
    state.update(next);
    expect(state.state).toMatchObject({ kind: 'tool', toolName: 'write_file' });
    vi.advanceTimersByTime(TypingIndicatorState.toolStalledAfterMs - 1);
    expect(state.state.kind).toBe('tool');
    state.dispose();
  });

  // risk: false stall alarm — a new streamed token resets the phase-aware stall through the built input.
  it('resets the stall timer when a new token arrives', () => {
    vi.useFakeTimers();
    const fixture = new TypingSourceFixture();
    vi.setSystemTime(fixture.start);
    const state = new TypingIndicatorState();
    state.update(fixture.builder.build(fixture.source()));

    vi.advanceTimersByTime(50_000);
    state.update(fixture.builder.build(fixture.source({ messages: [fixture.user('u1'), fixture.streaming('a')] })));
    state.update(fixture.builder.build(fixture.source()));
    vi.advanceTimersByTime(50_000);
    expect(state.state.kind).toBe('running');
    vi.advanceTimersByTime(TypingIndicatorState.thinkingStalledAfterMs - 50_000 - 1);
    expect(state.state.kind).toBe('running');
    vi.advanceTimersByTime(1);
    expect(state.state.kind).toBe('stalled');
    state.dispose();
  });

  // risk: blank tail (T1) — Brief hides streaming text, so the bubble must keep the tail until the final reply shows.
  it('keeps the bubble in Brief while the answer streams and hides it once the final reply lands', () => {
    vi.useFakeTimers();
    const fixture = new TypingSourceFixture();
    vi.setSystemTime(fixture.start);
    const state = new TypingIndicatorState();
    const streamingTurn = [fixture.user('u1'), fixture.streaming('Half an answer')];

    state.update(fixture.builder.build(fixture.source({ reportingLevel: 'fatal', runState: fixture.streamingRun(), messages: streamingTurn })));
    expect(state.state.kind).toBe('running');
    expect(state.state.shouldRender).toBe(true);
    expect(state.state.bubbleVisible).toBe(true);

    // An interim sealed segment is hidden in Brief too, so the bubble stays.
    state.update(fixture.builder.build(fixture.source({
      reportingLevel: 'fatal', runState: fixture.thinking(), messages: [fixture.user('u1'), fixture.reply('interim')],
    })));
    expect(state.state.bubbleVisible).toBe(true);

    // The final reply closes the bubble even while the root still reads 'streaming'.
    state.update(fixture.builder.build(fixture.source({
      reportingLevel: 'fatal', runState: fixture.streamingRun(), messages: [fixture.user('u1'), fixture.reply('final')],
    })));
    expect(state.state.kind).toBe('hidden');
    expect(state.state.shouldRender).toBe(false);

    state.update(fixture.builder.build(fixture.source({
      reportingLevel: 'fatal', runState: { phase: 'idle' }, messages: [fixture.user('u1'), fixture.reply('final')],
    })));
    expect(state.state.shouldRender).toBe(false);
    state.dispose();
  });

  // risk: duplicate tail — in Standard and Detailed the streaming text takes the bubble's place.
  it('hides the bubble while text streams in Standard and Detailed', () => {
    vi.useFakeTimers();
    const fixture = new TypingSourceFixture();
    vi.setSystemTime(fixture.start);
    for (const reportingLevel of ['info', 'debug'] as const) {
      const state = new TypingIndicatorState();
      state.update(fixture.builder.build(fixture.source({
        reportingLevel, runState: fixture.streamingRun(), messages: [fixture.user('u1'), fixture.streaming('Half')],
      })));
      expect(state.state.kind).toBe('streaming');
      expect(state.state.shouldRender).toBe(false);
      state.dispose();
    }
  });

  it('requests authoritative run-state verification for a terminal reply in every reporting mode', () => {
    const fixture = new TypingSourceFixture();
    const messages = [fixture.user('u1'), fixture.reply('final')];
    for (const reportingLevel of ['fatal', 'info', 'debug'] as const) {
      const input = fixture.builder.build(fixture.source({
        reportingLevel,
        runState: fixture.streamingRun(),
        messages,
        threadUpdatedAt: fixture.start + 2,
      }));
      expect(input.needsRunStateVerification).toBe(true);
      if (reportingLevel === 'fatal') expect(input.finalReply).toBe(true);
      else expect(input.finalReply).toBe(false);
    }
  });

  it('does not verify a final reply after newer tool or working-agent activity, or during a remote run', () => {
    const fixture = new TypingSourceFixture();
    const final = fixture.reply('final');
    const tool = { id: 'later-tool', kind: 'tool', createdAt: final.createdAt + 1, tool: 'exec', status: 'running' } as Message;

    expect(fixture.builder.build(fixture.source({
      runState: fixture.streamingRun(), messages: [fixture.user('u1'), final, tool],
    })).needsRunStateVerification).toBe(false);
    expect(fixture.builder.build(fixture.source({
      runState: fixture.streamingRun(), messages: [fixture.user('u1'), final],
      agents: [fixture.agent({ lastActivityAt: new Date(final.createdAt + 1).toISOString() })],
    })).needsRunStateVerification).toBe(false);
    expect(fixture.builder.build(fixture.source({
      runState: fixture.streamingRun(), remoteRunning: true, messages: [fixture.user('u1'), final],
    })).needsRunStateVerification).toBe(false);
  });
});

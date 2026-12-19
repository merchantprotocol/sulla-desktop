// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MessageId } from '@pkg/pages/chat/types/chat';
import type { Message, SullaMessage, UserMessage } from '@pkg/pages/chat/models/Message';
import type { RunState } from '@pkg/pages/chat/models/RunState';
import { waitingOn } from '@pkg/pages/chat/messages/waitingStatus';
import { TypingIndicatorState, type TypingIndicatorAgent, type TypingIndicatorInput } from '@pkg/pages/chat/components/transcript/TypingIndicatorState';

const messageId = 'message-1' as MessageId;
const workingAgent = (key: string, state: TypingIndicatorAgent['state'] = 'working'): TypingIndicatorAgent => ({
  key, initials: key.slice(0, 2).toUpperCase(), name: `Agent ${key}`, state, activityKey: `${key}:${state}`,
});

function input(runState: RunState, overrides: Partial<TypingIndicatorInput> = {}): TypingIndicatorInput {
  const activityAt = Date.now();
  return {
    runState,
    agents: [],
    waiting: false,
    assistantStreaming: false,
    streamingTextVisible: true,
    finalReply: false,
    retryAvailable: false,
    activityAt,
    activityKey: `${runState.phase}:${'startedAt' in runState ? runState.startedAt : 'at' in runState ? runState.at : 'idle'}`,
    ...overrides,
  };
}

describe('TypingIndicatorState', () => {
  afterEach(() => vi.useRealTimers());

  it('maps live controller phases to running, streaming, and named tool states', () => {
    const state = new TypingIndicatorState();

    state.update(input({ phase: 'thinking', startedAt: Date.now(), messageId }));
    expect(state.state.kind).toBe('running');
    expect(state.state.bubbleVisible).toBe(true);

    state.update(input({ phase: 'streaming', startedAt: Date.now(), messageId }));
    expect(state.state.kind).toBe('streaming');
    expect(state.state.shouldRender).toBe(false);
    expect(state.state.bubbleVisible).toBe(false);

    state.update(input({ phase: 'thinking', startedAt: Date.now(), messageId }, { assistantStreaming: true }));
    expect(state.state.kind).toBe('streaming');

    state.update(input({ phase: 'tool', startedAt: Date.now(), messageId, tool: 'read_file' }));
    expect(state.state.kind).toBe('tool');
    expect(state.state.toolName).toBe('read_file');
    expect(state.state.bubbleVisible).toBe(true);
    state.dispose();
  });

  // risk: blank tail (T1) — when streaming text is hidden (Brief) the running bubble must stay.
  it('keeps the running bubble when streaming text is not visible', () => {
    const state = new TypingIndicatorState();
    state.update(input({ phase: 'streaming', startedAt: Date.now(), messageId }, { streamingTextVisible: false }));
    expect(state.state.kind).toBe('running');
    expect(state.state.bubbleVisible).toBe(true);

    state.update(input({ phase: 'thinking', startedAt: Date.now(), messageId }, { assistantStreaming: true, streamingTextVisible: false }));
    expect(state.state.kind).toBe('running');

    state.update(input({ phase: 'idle' }, { streamingTextVisible: false, finalReply: true }));
    expect(state.state.kind).toBe('hidden');
    state.dispose();
  });

  it('parks the root only while scoped working agents remain and exposes their avatars', () => {
    const state = new TypingIndicatorState();
    state.update(input({ phase: 'idle' }, {
      agents: [workingAgent('cm'), workingAgent('lx'), workingAgent('wait', 'parked')],
    }));

    expect(state.state.kind).toBe('parked');
    expect(state.state.shouldRender).toBe(true);
    expect(state.state.bubbleVisible).toBe(false);
    expect(state.state.agents.map(agent => agent.key)).toEqual(['cm', 'lx']);

    state.update(input({ phase: 'idle' }, { agents: [workingAgent('wait', 'parked')] }));
    expect(state.state.kind).toBe('hidden');
    state.dispose();
  });

  it('keeps the bubble for a Sulla message until the current run is terminal', () => {
    const reply: SullaMessage = {
      id: messageId, kind: 'sulla', createdAt: Date.now(), text: 'Launching workers…', model: 'fixture',
    };
    const currentTurn = [reply];
    const runStates: RunState[] = [
      { phase: 'thinking', startedAt: Date.now(), messageId },
      { phase: 'tool', startedAt: Date.now(), messageId, tool: 'read_file' },
    ];
    const state = new TypingIndicatorState();

    for (const runState of runStates) {
      const finalReply = TypingIndicatorState.hasTerminalReply(currentTurn, runState);
      expect(finalReply).toBe(false);
      state.update(input(runState, { finalReply }));
      expect(state.state.shouldRender).toBe(true);
      expect(state.state.bubbleVisible).toBe(true);
      expect(state.state.kind).toBe(runState.phase === 'tool' ? 'tool' : 'running');
    }

    state.dispose();
  });

  it('hides a final reply with idle or error in the same update', () => {
    const state = new TypingIndicatorState();
    const reply: SullaMessage = {
      id: messageId, kind: 'sulla', createdAt: Date.now(), text: 'Done.', model: 'fixture',
    };
    const currentTurn = [reply];

    const idle = { phase: 'idle' } as const;
    const idleFinalReply = TypingIndicatorState.hasTerminalReply(currentTurn, idle);
    expect(idleFinalReply).toBe(true);
    state.update(input(idle, { finalReply: idleFinalReply }));
    expect(state.state.kind).toBe('hidden');
    expect(state.state.bubbleVisible).toBe(false);

    const error = { phase: 'error', message: 'late terminal event', at: Date.now() } as const;
    const errorFinalReply = TypingIndicatorState.hasTerminalReply(currentTurn, error);
    expect(errorFinalReply).toBe(true);
    state.update(input(error, { finalReply: errorFinalReply }));
    expect(state.state.kind).toBe('hidden');
    expect(state.state.shouldRender).toBe(false);

    state.update(input({ phase: 'paused', reason: 'user', at: Date.now() }));
    expect(state.state.kind).toBe('stopped');
    expect(state.state.shouldRender).toBe(true);
    expect(state.state.bubbleVisible).toBe(false);
    state.dispose();
  });

  it('keeps scoped working agents parked after the root reply', () => {
    const reply: SullaMessage = {
      id: messageId, kind: 'sulla', createdAt: Date.now(), text: 'The root reply is ready.', model: 'fixture',
    };
    const runState = { phase: 'idle' } as const;
    const finalReply = TypingIndicatorState.hasTerminalReply([reply], runState);
    const state = new TypingIndicatorState();

    expect(finalReply).toBe(true);
    state.update(input(runState, { finalReply, agents: [workingAgent('worker-1')] }));

    expect(state.state.kind).toBe('parked');
    expect(state.state.shouldRender).toBe(true);
    expect(state.state.bubbleVisible).toBe(false);
    expect(state.state.agents.map(agent => agent.key)).toEqual(['worker-1']);
    state.dispose();
  });

  it('requires the Sulla reply to be the last message in the current turn', () => {
    const reply: SullaMessage = {
      id: messageId, kind: 'sulla', createdAt: Date.now(), text: 'Launching workers…', model: 'fixture',
    };
    const tool = { id: 'tool-message' as MessageId, kind: 'tool', createdAt: Date.now(), tool: 'read_file', desc: '', status: 'ok' } as const;

    expect(TypingIndicatorState.hasTerminalReply([reply, tool as Message], { phase: 'idle' })).toBe(false);
  });

  it('does not render the legacy waiting row beside the bubble for a running user turn', () => {
    const userMessage: UserMessage = {
      id: messageId,
      kind: 'user',
      createdAt: Date.now(),
      text: 'Hello',
    };
    const waiting = waitingOn([userMessage], true);
    expect(waiting).not.toBeNull();

    const state = new TypingIndicatorState();
    state.update(input({ phase: 'thinking', startedAt: Date.now(), messageId }, { waiting: Boolean(waiting) }));

    expect(state.state.kind).toBe('running');
    expect(state.state.shouldRender).toBe(true);
    expect(state.state.waitingFallbackVisible).toBe(false);

    state.update(input({ phase: 'awaiting_approval', startedAt: Date.now(), messageId }, { waiting: Boolean(waiting) }));
    expect(state.state.kind).toBe('hidden');
    expect(state.state.waitingFallbackVisible).toBe(true);
    state.dispose();
  });

  it('shows retry on errors and keeps the error row separate from the typing bubble', () => {
    const state = new TypingIndicatorState();
    state.update(input({ phase: 'error', message: 'Connection lost', at: Date.now() }, { retryAvailable: true }));

    expect(state.state.kind).toBe('error');
    expect(state.state.errorMessage).toBe('Connection lost');
    expect(state.state.retryAvailable).toBe(true);
    expect(state.state.bubbleVisible).toBe(false);
    state.dispose();
  });

  it('uses phase-aware quiet thresholds and exposes the stalled phase, activity time, and retry action', () => {
    vi.useFakeTimers();
    const start = 1_700_000_000_000;
    vi.setSystemTime(start);
    const state = new TypingIndicatorState();
    state.update(input({ phase: 'thinking', startedAt: start, messageId }, {
      activityAt: start, activityKey: 'think:start', retryAvailable: true,
    }));

    vi.advanceTimersByTime(TypingIndicatorState.thinkingStalledAfterMs - 1);
    expect(state.state.kind).toBe('running');
    vi.advanceTimersByTime(1);
    expect(state.state.kind).toBe('stalled');
    expect(state.state.bubbleVisible).toBe(true);
    expect(state.state.stalledPhase).toBe('thinking');
    expect(state.state.lastActivityAt).toBe(start);
    expect(state.state.retryAvailable).toBe(true);

    const nextAt = Date.now();
    state.update(input({ phase: 'tool', startedAt: nextAt, messageId, tool: 'shell' }, { activityAt: nextAt, activityKey: 'tool:shell' }));
    expect(state.state.kind).toBe('tool');
    vi.advanceTimersByTime(TypingIndicatorState.toolStalledAfterMs - 1);
    expect(state.state.kind).toBe('tool');
    vi.advanceTimersByTime(1);
    expect(state.state.kind).toBe('stalled');
    expect(state.state.toolName).toBe('shell');
    expect(state.state.stalledPhase).toBe('tool');

    const streamAt = Date.now();
    state.update(input({ phase: 'thinking', startedAt: streamAt, messageId }, {
      assistantStreaming: true, activityAt: streamAt, activityKey: 'think:stream',
    }));
    vi.advanceTimersByTime(TypingIndicatorState.streamingStalledAfterMs);
    expect(state.state.kind).toBe('stalled');
    expect(state.state.stalledPhase).toBe('streaming');
    state.dispose();
  });

  it('uses a running tool card name and the tool quiet threshold while the root run is thinking', () => {
    vi.useFakeTimers();
    const start = 1_700_000_000_000;
    vi.setSystemTime(start);
    const state = new TypingIndicatorState();
    state.update(input({ phase: 'thinking', startedAt: start, messageId }, {
      activeToolName: 'read_file', activityAt: start, activityKey: 'thinking:tool:read_file',
    }));

    expect(state.state.kind).toBe('tool');
    expect(state.state.toolName).toBe('read_file');
    vi.advanceTimersByTime(180_000 - 1);
    expect(state.state.kind).toBe('tool');
    vi.advanceTimersByTime(1);
    expect(state.state).toMatchObject({ kind: 'stalled', toolName: 'read_file', stalledPhase: 'tool' });
    state.dispose();
  });

  it('reports only actual bubble stall transitions with quiet duration and last safe activity', () => {
    // risk: diagnostics accuracy — repeated recomputes must not duplicate a yellow episode.
    vi.useFakeTimers();
    const start = 1_700_000_000_000;
    vi.setSystemTime(start);
    const transitions: Array<{ transition: string; source: string; activitySource: string; quietMs: number; lastActivityAt: number; clientRunId?: string }> = [];
    const state = new TypingIndicatorState(undefined, transition => transitions.push(transition));
    state.update(input({ phase: 'thinking', startedAt: start, messageId }, {
      activityAt: start, activityKey: 'turn:start', clientRunId: 'user-1', activitySource: 'tool_start',
    }));

    vi.advanceTimersByTime(TypingIndicatorState.thinkingStalledAfterMs);
    expect(state.state.kind).toBe('stalled');
    expect(transitions).toEqual([expect.objectContaining({
      transition: 'entered', source: 'timer', activitySource: 'tool_start',
      quietMs: TypingIndicatorState.thinkingStalledAfterMs, lastActivityAt: start, clientRunId: 'user-1',
    })]);

    const nextAt = Date.now();
    state.update(input({ phase: 'tool', startedAt: nextAt, messageId, tool: 'shell' }, {
      activityAt: nextAt, activityKey: 'turn:tool', clientRunId: 'user-1', activitySource: 'tool_result',
    }));
    expect(state.state.kind).toBe('tool');
    expect(transitions).toHaveLength(2);
    expect(transitions[1]).toMatchObject({ transition: 'cleared', source: 'tool_result', activitySource: 'tool_result', quietMs: 0 });
    state.dispose();
  });

  // risk: missing live feedback — a remote/mobile-driven run shows the bubble although the local runState is idle (T1).
  it('shows the running bubble for a remote run and hides it as soon as the remote run ends', () => {
    const state = new TypingIndicatorState();
    state.update(input({ phase: 'idle' }, { remoteRunning: true, activityKey: 'remote:on' }));
    expect(state.state.kind).toBe('running');
    expect(state.state.bubbleVisible).toBe(true);

    state.update(input({ phase: 'idle' }, { remoteRunning: true, assistantStreaming: true, activityKey: 'remote:stream' }));
    expect(state.state.kind).toBe('streaming');

    state.update(input({ phase: 'idle' }, { remoteRunning: false, finalReply: true, activityKey: 'remote:off' }));
    expect(state.state.kind).toBe('hidden');
    expect(state.state.shouldRender).toBe(false);
    state.dispose();
  });

  // risk: false alarm or silent stall — remote execution uses the longer thinking threshold.
  it('stalls a quiet remote run at the thinking threshold', () => {
    vi.useFakeTimers();
    const start = 1_700_000_000_000;
    vi.setSystemTime(start);
    const state = new TypingIndicatorState();
    state.update(input({ phase: 'idle' }, { remoteRunning: true, retryAvailable: true, activityAt: start, activityKey: 'remote:on' }));

    vi.advanceTimersByTime(TypingIndicatorState.thinkingStalledAfterMs - 1);
    expect(state.state.kind).toBe('running');
    vi.advanceTimersByTime(1);
    expect(state.state.kind).toBe('stalled');
    expect(state.state.stalledPhase).toBe('remote');
    expect(state.state.retryAvailable).toBe(false);
    state.dispose();
  });

  it('parks a quiet root run while workers are active without emitting a false stall trace', () => {
    vi.useFakeTimers();
    const start = 1_700_000_000_000;
    vi.setSystemTime(start);
    const transitions: Array<{ transition: string }> = [];
    const state = new TypingIndicatorState(undefined, transition => transitions.push(transition));
    state.update(input({ phase: 'thinking', startedAt: start, messageId }, {
      activityAt: start, activityKey: 'root:start', agents: [workingAgent('worker')],
    }));

    vi.advanceTimersByTime(TypingIndicatorState.thinkingStalledAfterMs);
    expect(state.state.kind).toBe('parked');
    expect(state.state.agents.map(agent => agent.key)).toEqual(['worker']);
    expect(transitions).toEqual([]);

    state.dispose();
  });

  it('formats live quiet durations in whole seconds, minutes, and hours', () => {
    expect(TypingIndicatorState.formatQuietDuration(0)).toBe('1s');
    expect(TypingIndicatorState.formatQuietDuration(59_999)).toBe('59s');
    expect(TypingIndicatorState.formatQuietDuration(60_000)).toBe('1m');
    expect(TypingIndicatorState.formatQuietDuration(125_000)).toBe('2m');
    expect(TypingIndicatorState.formatQuietDuration(3_600_000)).toBe('1h');
    expect(TypingIndicatorState.formatQuietDuration(3_900_000)).toBe('1h 5m');
  });
});

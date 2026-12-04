// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../middleware/SubconsciousMiddleware', () => ({
  runSubconsciousMiddleware: vi.fn(),
  runV7MemoryWriter: vi.fn(),
}));

import { AgentGraphRouter } from '../../../nodes/AgentGraphRouter';
import { AgentNode } from '../../../nodes/AgentNode';

const NO_ANSWER_DIAGNOSTIC = "I couldn't produce a reply for this turn.";

function createState(metadataOverrides: Record<string, unknown> = {}, messages?: any[]): any {
  return {
    messages: messages || [{ role: 'user', content: 'Please help.' }],
    metadata: {
      action: 'direct_answer',
      threadId: 'thread-1',
      wsChannel: 'sulla-desktop',
      inputSource: 'keyboard',
      isSubAgent: false,
      consecutiveSameNode: 0,
      cycleComplete: false,
      waitingForUser: false,
      options: { abort: undefined },
      ...metadataOverrides,
    },
  };
}

function createNodeHarness(resultText: string | null, afterAgent?: (state: any) => void) {
  const node = new AgentNode();
  const sentMessages: any[] = [];
  const executeAgent = vi.spyOn(node as any, 'executeAgent').mockImplementation(async(_prompt: string, state: any) => {
    afterAgent?.(state);
    return resultText;
  });

  vi.spyOn(node as any, 'getChatController').mockReturnValue({ setMode: vi.fn() });
  vi.spyOn(node as any, 'enrichPrompt').mockResolvedValue('test prompt');
  vi.spyOn(node as any, 'shouldInjectObservationsForAgent').mockResolvedValue(false);
  vi.spyOn(node as any, 'injectTurnContext').mockResolvedValue(undefined);
  vi.spyOn(node as any, 'injectSubconsciousAssistantContext').mockImplementation(() => undefined);
  vi.spyOn(node as any, 'wsChatMessage').mockImplementation(async(...args: any[]) => {
    sentMessages.push(args);
    return true;
  });

  return { node, executeAgent, sentMessages };
}

describe('AgentNode missing interactive reply', () => {
  afterEach(() => vi.restoreAllMocks());

  // risk: user-facing turn silently ended after an empty DONE or a provider's
  // standalone no-response sentinel; verify the diagnostic is emitted and the
  // graph still ends instead of re-running the tool loop to invent a reply.
  it.each(['<AGENT_DONE></AGENT_DONE>', 'No response requested.'])('surfaces a diagnostic for terminal interactive output %s', async(resultText) => {
    const state = createState();
    const { node, executeAgent, sentMessages } = createNodeHarness(resultText);

    await node.execute(state);

    expect(sentMessages.some(([, content]) => content === NO_ANSWER_DIAGNOSTIC)).toBe(true);
    expect(sentMessages.some(([, content]) => content === 'No response requested.')).toBe(false);
    expect(state.messages.some((message: any) => message.role === 'assistant' && message.content === NO_ANSWER_DIAGNOSTIC)).toBe(true);
    expect(state.metadata.agent.response).toBe(NO_ANSWER_DIAGNOSTIC);
    expect(executeAgent).toHaveBeenCalledTimes(1);
    expect(new AgentGraphRouter().route(state)).toBe('end');
  });

  it('accepts a visible assistant reply already produced during this turn', async() => {
    const state = createState({
      consecutiveSameNode: 1,
    }, [
      { role: 'user', content: 'Please help.' },
      { role: 'assistant', content: 'Here is the result.', metadata: { timestamp: Date.now() } },
    ]);
    const { node, sentMessages } = createNodeHarness('<AGENT_DONE></AGENT_DONE>');

    await node.execute(state);

    expect(sentMessages.some(([, content]) => content === NO_ANSWER_DIAGNOSTIC)).toBe(false);
  });

  it.each([
    ['workflow turns', { activeWorkflow: { status: 'running' } }],
    ['workflow steps', { workflowNodeId: 'step-1' }],
    ['awaiting user input', { waitingForUser: true }],
    ['system turns', { inputSource: 'system' }],
    ['secretary analysis', { inputSource: 'secretary-analysis' }],
    ['voice turns', { inputSource: 'voice' }],
    ['intentionally muted turns', { _muteWsChat: true }],
    ['subconscious turns', { subconsciousSilent: true }],
    ['sub-agent turns', { isSubAgent: true }],
    ['durable delegated work', { delegatedJobId: 'job-1' }],
  ])('preserves %s as an alternate disposition', async(_name, metadataOverrides) => {
    const state = createState(metadataOverrides as Record<string, unknown>);
    const { node, sentMessages } = createNodeHarness('<AGENT_DONE></AGENT_DONE>');

    await node.execute(state);

    expect(sentMessages.some(([, content]) => content === NO_ANSWER_DIAGNOSTIC)).toBe(false);
  });

  it('does not report a missing reply after a successful durable Files output', async() => {
    const state = createState();
    const { node, sentMessages } = createNodeHarness('<AGENT_DONE></AGENT_DONE>', currentState => {
      currentState.messages.push({
        role: 'user',
        content: [{ type: 'tool_result', content: 'tool: files_open\nresult:\n{"fileId":"file-1"}' }],
        metadata: { kind: 'tool_result', toolName: 'files_open', success: true },
      });
    });

    await node.execute(state);

    expect(sentMessages.some(([, content]) => content === NO_ANSWER_DIAGNOSTIC)).toBe(false);
  });

  it('does not report a missing reply after a successful durable agent-job output', async() => {
    const state = createState();
    const { node, sentMessages } = createNodeHarness('<AGENT_DONE></AGENT_DONE>', currentState => {
      currentState.messages.push({
        role: 'user',
        content: 'tool: agents_spawn_agent\nresult:\n{"jobId":"job-1","status":"running"}',
        metadata: { kind: 'tool_result', toolName: 'agents_spawn_agent', success: true },
      });
    });

    await node.execute(state);

    expect(sentMessages.some(([, content]) => content === NO_ANSWER_DIAGNOSTIC)).toBe(false);
  });

  it('does not replace an explicit await disposition with a no-answer notice', async() => {
    const state = createState();
    const { node, sentMessages } = createNodeHarness('<AGENT_DONE>Needs user input: yes</AGENT_DONE>');

    await node.execute(state);

    expect(sentMessages.some(([, content]) => content === NO_ANSWER_DIAGNOSTIC)).toBe(false);
  });

  it('keeps scoped aborts as aborts instead of reporting a completed turn', async() => {
    const controller = new AbortController();
    controller.abort();
    const state = createState({ options: { abort: controller.signal } });
    const { node, executeAgent, sentMessages } = createNodeHarness('');

    await expect(node.execute(state)).rejects.toMatchObject({ name: 'AbortError' });

    expect(executeAgent).toHaveBeenCalledTimes(1);
    expect(sentMessages.some(([, content]) => content === NO_ANSWER_DIAGNOSTIC)).toBe(false);
  });
});

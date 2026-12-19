// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));

vi.mock('../../../middleware/SubconsciousMiddleware', () => ({
  runSubconsciousMiddleware: vi.fn(),
}));

import { AgentGraphRouter } from '../../../nodes/AgentGraphRouter';
import { AgentNode } from '../../../nodes/AgentNode';
import { BaseTool, type ToolResponse } from '../../../tools/base';
import type { BaseThreadState } from '../../../nodes/Graph';

const NO_ANSWER_DIAGNOSTIC = "I couldn't produce a reply for this turn.";

type AgentExecutionTarget = {
  executeAgent(systemPrompt: string, state: BaseThreadState): Promise<string | null>;
};

function createState(metadataOverrides: Record<string, unknown> = {}, messages?: any[]): any {
  return {
    messages: messages || [{ id: 'user-turn-1', role: 'user', content: 'Please help.' }],
    metadata: {
      action: 'direct_answer',
      threadId: 'thread-1',
      wsChannel: 'sulla-desktop',
      inputSource: 'keyboard',
      isSubAgent: false,
      desktopChatVisible: true,
      consecutiveSameNode: 0,
      cycleComplete: false,
      waitingForUser: false,
      options: { abort: undefined },
      ...metadataOverrides,
    },
  };
}

class InlineFileReferenceTestTool extends BaseTool {
  name = 'inline_file_reference_test';
  description = 'Exercises inline file-reference delivery.';

  async deliver(record: unknown): Promise<void> {
    await this.emitInlineFileReference(record);
  }

  protected override async _validatedCall(_input: Record<string, unknown>): Promise<ToolResponse> {
    return { successBoolean: true, responseString: 'ok' };
  }
}

function createNodeHarness(resultText: string | null, afterAgent?: (state: BaseThreadState) => void) {
  const node = new AgentNode();
  const sentMessages: any[] = [];
  const executionTarget = node as unknown as AgentExecutionTarget;
  const executeAgent = vi.spyOn(executionTarget, 'executeAgent').mockImplementation(async(_prompt: string, state: BaseThreadState) => {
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
    ['secretary chat', { inputSource: 'secretary-chat' }],
    ['secretary wake', { inputSource: 'secretary-wake' }],
    ['voice turns', { inputSource: 'voice' }],
    ['unidentified or non-visible chat turns', { desktopChatVisible: false }],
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

  it.each([
    ['successful background Files write', 'files_put', 'tool: files_put\nresult:\n{"fileId":"file-1"}'],
    ['successful background job check', 'agents_check_agent_jobs', 'tool: agents_check_agent_jobs\nresult:\n{"jobId":"job-1","status":"running"}'],
  ])('still reports a missing reply after a %s', async(_name, toolName, content) => {
    const state = createState();
    const { node, sentMessages } = createNodeHarness('<AGENT_DONE></AGENT_DONE>', currentState => {
      currentState.messages.push({
        role: 'user',
        content,
        metadata: { kind: 'tool_result', toolName, success: true },
      });
    });

    await node.execute(state);

    expect(sentMessages.some(([, message]) => message === NO_ANSWER_DIAGNOSTIC)).toBe(true);
  });

  it('accepts a delivered inline file card for the exact current keyboard turn', async() => {
    const state = createState();
    const tool = new InlineFileReferenceTestTool();
    tool.setState(state);
    tool.sendChatMessage = vi.fn(async() => true);

    await tool.deliver({ fileId: 'file-1' });

    expect(state.metadata.deliveredInlineFileReferenceTurnId).toBe('user-turn-1');
    const { node, sentMessages } = createNodeHarness('<AGENT_DONE></AGENT_DONE>');
    await node.execute(state);

    expect(sentMessages.some(([, message]) => message === NO_ANSWER_DIAGNOSTIC)).toBe(false);
  });

  it('does not count an inline file reference that was not delivered', async() => {
    const state = createState();
    const tool = new InlineFileReferenceTestTool();
    tool.setState(state);
    tool.sendChatMessage = vi.fn(async() => false);

    await expect(tool.deliver({ fileId: 'file-1' })).rejects.toThrow('Inline file reference was not delivered');
    expect(state.metadata.deliveredInlineFileReferenceTurnId).toBeUndefined();
  });

  it('does not stamp an inline file card with an older ID when the latest user message has none', async() => {
    const state = createState({}, [
      { id: 'user-turn-old', role: 'user', content: 'Earlier request.' },
      { role: 'user', content: 'Current request.' },
      { role: 'user', content: 'tool output', metadata: { kind: 'tool_result' } },
    ]);
    const tool = new InlineFileReferenceTestTool();
    tool.setState(state);
    tool.sendChatMessage = vi.fn(async() => true);

    await tool.deliver({ fileId: 'file-1' });

    expect(state.metadata.deliveredInlineFileReferenceTurnId).toBeUndefined();
  });

  it('does not let a delayed file card for an older turn suppress a new-turn diagnostic', async() => {
    const state = createState();
    let resolveSend!: (sent: boolean) => void;
    const tool = new InlineFileReferenceTestTool();
    tool.setState(state);
    tool.sendChatMessage = vi.fn(() => new Promise<boolean>((resolve) => { resolveSend = resolve; }));

    const delivery = tool.deliver({ fileId: 'file-1' });
    state.messages.push({ id: 'user-turn-2', role: 'user', content: 'One more thing.' });
    resolveSend(true);
    await delivery;

    expect(state.metadata.deliveredInlineFileReferenceTurnId).toBe('user-turn-1');
    const { node, sentMessages } = createNodeHarness('<AGENT_DONE></AGENT_DONE>');
    await node.execute(state);

    expect(sentMessages.some(([, message]) => message === NO_ANSWER_DIAGNOSTIC)).toBe(true);
  });

  it('does not borrow an older user-turn ID when the latest non-tool user message has none', async() => {
    const state = createState({}, [
      { id: 'user-turn-old', role: 'user', content: 'Earlier request.' },
      { role: 'user', content: 'Please help.' },
      { role: 'user', content: 'tool output', metadata: { kind: 'tool_result' } },
    ]);
    const { node, sentMessages } = createNodeHarness('<AGENT_DONE></AGENT_DONE>');

    await node.execute(state);

    expect(sentMessages.some(([, message]) => message === NO_ANSWER_DIAGNOSTIC)).toBe(false);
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

  // Story: Desktop chat heartbeat turns that emit <overheard> surface the status text visibly without raw protocol tags
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC3, BK2)
  // Catches: non-voice heartbeat <overheard> turns vanishing silently or leaking <overheard>/<AGENT_DONE> tags into transcript history
  it('surfaces non-empty <overheard> text cleanly on desktop chat heartbeat turns without raw tags', async() => {
    const state = createState(
      { inputSource: 'system', source: 'agent_heartbeat' },
      [{ id: 'hb-turn-1', role: 'user', content: 'Heartbeat check.', metadata: { source: 'agent_heartbeat', inputSource: 'system' } }],
    );
    const { node, sentMessages } = createNodeHarness('<overheard>All good</overheard><AGENT_DONE></AGENT_DONE>');

    await node.execute(state);

    expect(sentMessages.some(([, content]) => content === NO_ANSWER_DIAGNOSTIC)).toBe(false);
    expect(state.metadata.agent.response).toBe('All good');
    const assistantMessages = state.messages.filter((m: any) => m.role === 'assistant');
    expect(assistantMessages.map((m: any) => m.content)).toEqual(['All good']);
    expect(assistantMessages[0].content).not.toMatch(/<overheard>|<AGENT_DONE>/i);
  });

  // Story: Empty <overheard></overheard><AGENT_DONE></AGENT_DONE> on a desktop chat heartbeat triggers a visible brief fallback instead of vanishing
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC3, BK2)
  // Catches: empty overheard heartbeat turns ending silently with no assistant reply or without brief reporting / TurnOutputCounter
  it('emits NO_ANSWER_DIAGNOSTIC with brief reporting and records TurnOutputCounter for empty <overheard> on a desktop chat heartbeat', async() => {
    const state = createState(
      { inputSource: 'system' },
      [{ id: 'hb-turn-empty', role: 'user', content: 'Heartbeat check.', metadata: { source: 'agent_heartbeat', inputSource: 'system' } }],
    );
    const { node, sentMessages } = createNodeHarness('<overheard></overheard><AGENT_DONE></AGENT_DONE>');

    await node.execute(state);

    const diagCall = sentMessages.find(([, content]) => content === NO_ANSWER_DIAGNOSTIC);
    expect(diagCall).toBeDefined();
    expect(diagCall?.[4]).toMatchObject({ standaloneReply: true, agentReporting: 'brief' });
    expect(state.metadata.turnOutputCount).toBe(1);
    expect(state.metadata.agent.response).toBe(NO_ANSWER_DIAGNOSTIC);
    expect(state.messages.some((m: any) => m.role === 'assistant' && m.content === NO_ANSWER_DIAGNOSTIC)).toBe(true);
  });

  // Story: Mixed visible prose and <overheard> on non-voice/heartbeat turns keeps visible prose verbatim without duplicating or leaking tags
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC3, BK2)
  // Catches: mixed visible text + <overheard> duplicating prose or leaking private overheard/wrapper tags
  it('preserves visible prose verbatim without leaking <overheard> or <AGENT_DONE> on mixed non-voice replies', async() => {
    const state = createState(
      { inputSource: 'system', source: 'agent_heartbeat' },
      [{ id: 'hb-turn-mixed', role: 'user', content: 'Heartbeat check.', metadata: { source: 'agent_heartbeat', inputSource: 'system' } }],
    );
    const { node, sentMessages } = createNodeHarness(
      'Build is still running (3/4 green).<overheard>private scratch note</overheard><AGENT_DONE>Checked build</AGENT_DONE>',
    );

    await node.execute(state);

    expect(sentMessages.some(([, content]) => content === NO_ANSWER_DIAGNOSTIC)).toBe(false);
    expect(state.metadata.agent.response).toBe('Build is still running (3/4 green).');
    const assistantMessages = state.messages.filter((m: any) => m.role === 'assistant');
    expect(assistantMessages.map((m: any) => m.content)).toEqual(['Build is still running (3/4 green).']);
    expect(assistantMessages[0].content).not.toContain('private scratch note');
    expect(assistantMessages[0].content).not.toMatch(/<overheard>|<AGENT_DONE>/i);
  });

  // Story: Secretary, intake, and text modes cannot suppress output behind <overheard>, while delegated manager heartbeats and generic system turns are not falsely forced into NO_ANSWER_DIAGNOSTIC
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC3, BK2)
  // Catches: secretary/intake suppressing overheard silently, or delegated/system turns getting spurious NO_ANSWER_DIAGNOSTIC banners
  it('unwraps <overheard> in secretary/intake/text modes and keeps delegated manager heartbeats and generic system turns free of false diagnostics', async() => {
    for (const modeOverrides of [
      { inputSource: 'voice', voiceMode: 'secretary' },
      { inputSource: 'microphone', voiceMode: 'intake' },
      { inputSource: 'keyboard' },
    ]) {
      const state = createState(modeOverrides);
      const { node } = createNodeHarness('<overheard>Visible status.</overheard><AGENT_DONE></AGENT_DONE>');
      await node.execute(state);
      expect(state.metadata.agent.response).toBe('Visible status.');
      expect(state.messages.at(-1)?.content).toBe('Visible status.');
    }

    // Delegated Coding Manager heartbeat (origin: 'agent_heartbeat', source: 'orchestrator_job_message', delegatedJobId)
    // and generic system turn must NOT be falsely forced into NO_ANSWER_DIAGNOSTIC.
    for (const [overrides, msgMeta] of [
      [{ inputSource: 'system', delegatedJobId: 'job-cm-1' }, { source: 'orchestrator_job_message', origin: 'agent_heartbeat' }],
      [{ inputSource: 'system', isSubAgent: true }, { source: 'agent_heartbeat' }],
      [{ inputSource: 'system' }, { source: 'backend' }],
    ] as const) {
      const state = createState(
        overrides as Record<string, unknown>,
        [{ id: 'delegated-turn-1', role: 'user', content: 'Wake.', metadata: msgMeta }],
      );
      const { node, sentMessages } = createNodeHarness('<AGENT_DONE></AGENT_DONE>');
      await node.execute(state);
      expect(sentMessages.some(([, content]) => content === NO_ANSWER_DIAGNOSTIC)).toBe(false);
    }
  });

  // Story: Consecutive identical heartbeat check-in replies across separate turns are never dropped by duplicate suppression
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC3, BK2)
  // Catches: AgentNode or BaseNode.appendResponse dropping a second heartbeat's check-in reply because the prior turn had identical text
  it('persists and emits consecutive identical heartbeat replies across separate turns', async() => {
    const state = createState(
      { inputSource: 'system', source: 'agent_heartbeat' },
      [
        { id: 'hb-1', role: 'user', content: 'Heartbeat 1', metadata: { source: 'agent_heartbeat' } },
        { role: 'assistant', content: 'All checks green.' },
        { id: 'hb-2', role: 'user', content: 'Heartbeat 2', metadata: { source: 'agent_heartbeat' } },
      ],
    );

    // 1. BaseNode.appendResponse stops dedup at the non-tool user message boundary.
    const nodeForAppend = new AgentNode();
    (nodeForAppend as any).appendResponse(state, 'All checks green.');
    expect(state.messages.filter((m: any) => m.role === 'assistant' && m.content === 'All checks green.')).toHaveLength(2);

    // 2. AgentNode.execute scopes alreadyStored to current turn so a fresh turn still stores its identical reply.
    const stateForExecute = createState(
      { inputSource: 'system', source: 'agent_heartbeat' },
      [
        { id: 'hb-1', role: 'user', content: 'Heartbeat 1', metadata: { source: 'agent_heartbeat' } },
        { role: 'assistant', content: 'All checks green.' },
        { id: 'hb-2', role: 'user', content: 'Heartbeat 2', metadata: { source: 'agent_heartbeat' } },
      ],
    );
    const { node } = createNodeHarness('All checks green.<AGENT_DONE></AGENT_DONE>');
    await node.execute(stateForExecute);
    expect(stateForExecute.messages.filter((m: any) => m.role === 'assistant' && m.content === 'All checks green.')).toHaveLength(2);
  });

  // Story: Always-listening voice and microphone <overheard> turns remain 100% silent in the UI and keep private overheard context in graph history
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC4)
  // Catches: voice/microphone <overheard> turns leaking into UI, falling back to <AGENT_DONE> technical summary, or losing private graph context
  it.each(['voice', 'microphone'] as const)(
    'keeps %s <overheard> turns completely invisible even with a non-empty <AGENT_DONE> summary and retains private history',
    async(inputSource) => {
      const rawOverheard = '<overheard>Background chatter</overheard><AGENT_DONE>Silent summary</AGENT_DONE>';
      const state = createState(
        { inputSource, agentId: 'conversationalist' },
        [{ id: `voice-turn-${ inputSource }`, role: 'user', content: 'Background talk' }],
      );
      const { node, sentMessages } = createNodeHarness(rawOverheard, (currentState) => {
        // Real BaseNode.appendResponse preserves private overheard context without counting visible output.
        (node as any).appendResponse(currentState, rawOverheard);
      });

      await node.execute(state);

      expect(sentMessages).toHaveLength(0);
      expect(state.metadata.agent.response).toBe('');
      expect(state.metadata.turnOutputCount).toBeUndefined();
      // Private <overheard> context is preserved in graph history for voice continuity.
      const assistantMessages = state.messages.filter((m: any) => m.role === 'assistant');
      expect(assistantMessages).toHaveLength(1);
      expect(assistantMessages[0].content).toContain('<overheard>Background chatter</overheard>');
    },
  );
});

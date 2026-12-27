// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app:         { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  default:     {
    app:         { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
    safeStorage: { isEncryptionAvailable: () => false },
  },
}));

vi.mock('../../../middleware/SubconsciousMiddleware', () => ({
  runSubconsciousMiddleware: vi.fn(),
}));

import { AgentNode } from '../../../nodes/AgentNode';
import { AGENT_ERROR_MESSAGE_PREFIX } from '../../../workflow/agentNodeError';

function createState(messages: any[], metadataOverrides: Record<string, unknown> = {}): any {
  return {
    messages,
    metadata: {
      action:              'direct_answer',
      threadId:            'spawn-agent-spin-repro',
      wsChannel:           'coding-manager',
      inputSource:         'system',
      isSubAgent:          true,
      desktopChatVisible:  false,
      consecutiveSameNode: 0,
      cycleComplete:       false,
      waitingForUser:      false,
      options:             { abort: undefined },
      ...metadataOverrides,
    },
  };
}

function stubNodeBoilerplate(node: AgentNode) {
  vi.spyOn(node as any, 'getChatController').mockReturnValue({ setMode: vi.fn() });
  vi.spyOn(node as any, 'enrichPrompt').mockResolvedValue('test prompt');
  vi.spyOn(node as any, 'shouldInjectObservationsForAgent').mockResolvedValue(false);
  vi.spyOn(node as any, 'injectTurnContext').mockResolvedValue(undefined);
  vi.spyOn(node as any, 'injectSubconsciousAssistantContext').mockImplementation(() => undefined);
  vi.spyOn(node as any, 'wsChatMessage').mockResolvedValue(true);
  vi.spyOn(node as any, 'updateAgentStatusNote').mockResolvedValue(undefined);
}

describe('AgentNode error + unseen-steer spin-loop guard', () => {
  afterEach(() => vi.restoreAllMocks());

  // risk: runaway loop — executeAgent returns plain AGENT_ERROR_MESSAGE_PREFIX without <AGENT_BLOCKED>;
  // previously extractAgentOutcome downgraded status to in_progress and requeuePendingSteers forced continue forever.
  it('stays blocked with cycleComplete=true and does not requeue unseen steers after an execution error', async() => {
    const node = new AgentNode();
    stubNodeBoilerplate(node);
    const inputLimitError = new Error(
      'Google Antigravity cannot send this turn within its input limit. Shorten the latest message or start a new chat with less context.',
    );
    vi.spyOn(node as any, 'normalizedChat').mockRejectedValue(inputLimitError);

    const steer = {
      id:       'steer-1',
      role:     'user',
      content:  'Child job finished.',
      metadata: { steerPending: true, inputSource: 'system' },
    };
    const state = createState([
      { id: 'brief-1', role: 'user', content: 'Build feature.' },
      steer,
    ]);

    await node.execute(state);

    expect(state.metadata.agent.status).toBe('blocked');
    expect(state.metadata.cycleComplete).toBe(true);
    expect(steer.metadata.steerPending).toBe(true);
    const lastMsg = state.messages[state.messages.length - 1];
    expect(lastMsg.role).toBe('assistant');
    expect(lastMsg.metadata?.kind).toBe('agent_error');
    expect(lastMsg.content.startsWith(AGENT_ERROR_MESSAGE_PREFIX)).toBe(true);
    expect(state.messages[state.messages.length - 1]).not.toBe(steer);
  });

  it('still requeues unseen steers and continues after a normal <AGENT_DONE> reply', async() => {
    const node = new AgentNode();
    stubNodeBoilerplate(node);
    vi.spyOn(node as any, 'executeAgent').mockResolvedValue('<AGENT_DONE>\nFinished.\n</AGENT_DONE>');

    const steer = {
      id:       'steer-2',
      role:     'user',
      content:  'Follow up while finishing.',
      metadata: { steerPending: true, inputSource: 'human' },
    };
    const state = createState([
      { id: 'brief-2', role: 'user', content: 'Original prompt.' },
      steer,
    ], { isSubAgent: false });

    await node.execute(state);

    expect(state.metadata.agent.status).toBe('continue');
    expect(state.metadata.cycleComplete).toBe(false);
    expect(state.messages[state.messages.length - 1]).toBe(steer);
  });
});

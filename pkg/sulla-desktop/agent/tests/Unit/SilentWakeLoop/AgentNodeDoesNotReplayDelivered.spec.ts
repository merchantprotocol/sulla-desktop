// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../middleware/SubconsciousMiddleware', () => ({ runSubconsciousMiddleware: vi.fn() }));

import { AgentGraphRouter } from '../../../nodes/AgentGraphRouter';
import { AgentNode } from '../../../nodes/AgentNode';

// Epic "Stop the silent wake loop" · acceptance list asked by Jonathon on 2026-12-23 · S1 (the loop's last link)

function harness(afterAgent: (state: any) => void) {
  const node = new AgentNode();
  vi.spyOn(node as any, 'executeAgent').mockImplementation((async(_prompt: string, st: any) => { afterAgent(st); return '[SILENT]' }) as any);
  vi.spyOn(node as any, 'getChatController').mockReturnValue({ setMode: vi.fn() });
  vi.spyOn(node as any, 'enrichPrompt').mockResolvedValue('test prompt');
  vi.spyOn(node as any, 'shouldInjectObservationsForAgent').mockResolvedValue(false);
  vi.spyOn(node as any, 'injectTurnContext').mockResolvedValue(undefined);
  vi.spyOn(node as any, 'injectSubconsciousAssistantContext').mockImplementation(() => undefined);
  vi.spyOn(node as any, 'wsChatMessage').mockResolvedValue(true);
  return node;
}

function state(messages: any[]): any {
  return {
    messages,
    metadata: {
      action: 'direct_answer', threadId: 'thread-1', wsChannel: 'sulla-desktop', inputSource: 'system', isSubAgent: true,
      consecutiveSameNode: 0, cycleComplete: false, waitingForUser: false, options: { abort: undefined },
    },
  };
}

describe('the agent turn does not loop back for a message the model already read', () => {
  afterEach(() => vi.restoreAllMocks());

  // Story: A worker that already read a manager message is not sent it again by the graph
  // Asked: 2026-12-23 · Source: S1 (original loop: leftover pending steer forced 'continue' every turn)
  // Catches: a pending copy of an already-delivered message making AgentNode force 'continue' and the router go back to the agent
  it('settles a pending copy of a delivered message instead of forcing continue', async() => {
    const delivered = { role: 'user', content: 'Manager: status?', metadata: { inputSource: 'system', jobMessageId: 'msg-1', steerPromptIncludedAt: 1, steerPending: false } };
    const replay = { role: 'user', content: 'Manager: status?', metadata: { inputSource: 'system', jobMessageId: 'msg-1', steerPending: true } };
    const s = state([{ role: 'user', content: 'start' }, delivered, { role: 'assistant', content: 'ok' }, replay]);

    await harness(() => undefined).execute(s);

    expect(replay.metadata.steerPending).toBe(false);
    expect(s.metadata.agent?.status).not.toBe('continue');
    expect(new AgentGraphRouter().route(s)).toBe('end');
  });

  // Story: a message that really arrived mid-turn is still answered
  // Asked: 2026-12-23 · Source: S1 break-it list (mid-turn manager message)
  // Catches: the replay filter dropping a genuinely new message so the worker never sees it
  it('still continues for a new message the model has not seen', async() => {
    const fresh = { role: 'user', content: 'Manager: new direction', metadata: { inputSource: 'system', jobMessageId: 'msg-2', steerPending: true } };
    const s = state([{ role: 'user', content: 'start' }]);

    await harness(st => { st.messages.push(fresh) }).execute(s);

    expect(s.metadata.agent?.status).toBe('continue');
    expect(new AgentGraphRouter().route(s)).toBe('agent');
  });
});

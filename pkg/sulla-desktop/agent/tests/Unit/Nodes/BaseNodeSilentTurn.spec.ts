// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';
import { tmpdir } from 'node:os';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../services/WebSocketClientService', () => ({ getWebSocketClientService: () => ({ send: async() => true }) }));
vi.mock('../../../services/ToolStepRecorder', () => ({
  ToolStepRecorder: class {
    static attachedTo(): null { return null }
    attachTo(): this { return this }
    startReasoningSpan(): void {}
    finishReasoningSpan(): void {}
  },
}));

import { BaseNode } from '@pkg/agent/nodes/BaseNode';
import { TurnOutputCounter } from '@pkg/agent/services/TurnOutputCounter';

class SilentTurnProbeNode extends BaseNode {
  constructor() { super('silent-turn-probe', 'Silent turn probe') }
  async execute(state: any): Promise<any> { return { state, decision: { type: 'end' } } }
  append(state: any, content: string): void { this.appendResponse(state, content) }
}

describe('BaseNode silent turn progress', () => {
  let node: SilentTurnProbeNode;

  beforeEach(() => {
    node = new SilentTurnProbeNode();
  });

  // Story: Jonathon's woken chats stop after a wrapper-only silent reply instead of running forever at the same message count
  // Asked: 2026-12-10 · Source: ACCEPTANCE-silent-turn-loops.md S1/S5 and logged 25-character reply incident
  // Catches: <AGENT_DONE></AGENT_DONE> being counted as useful output even though it stores no assistant message
  it('treats the logged 25-character empty DONE wrapper as no usable output', () => {
    const state = {
      metadata: { threadId: 'synthetic-silent-turn', turnOutputCount: 7 },
      messages: [{ role: 'user', content: '[Heartbeat] synthetic wake' }],
    } as any;
    const messageCountBefore = state.messages.length;

    node.append(state, '<AGENT_DONE></AGENT_DONE>');

    expect(state.messages).toHaveLength(messageCountBefore);
    expect(new TurnOutputCounter(state.metadata).read()).toBe(7);
  });
});

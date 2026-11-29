// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';
import { tmpdir } from 'node:os';

import { afterEach, describe, expect, it, vi } from 'vitest';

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
import { RunActivity } from '@pkg/agent/services/RunActivity';

type ProviderCallbacks = {
  onToolStarted: (event: { toolUseId: string; toolName: string }) => void;
  onToolEvent: (event: { toolUseId: string; toolName: string; resultChars: number }) => void;
  onModelRequestStart: () => void;
};

class ProviderProbeNode extends BaseNode {
  constructor() { super('activity-probe', 'Activity probe') }
  async execute(state: any): Promise<any> { return { state, decision: { type: 'end' } } }
}

class ProviderTransportFixture {
  async run(
    activityKeys: string[],
    script: (callbacks: ProviderCallbacks) => Promise<void>,
    providerId: 'codex' | 'claude',
  ): Promise<unknown> {
    const node = new ProviderProbeNode();
    vi.spyOn(node as any, 'wsChatMessage').mockResolvedValue(undefined);
    vi.spyOn(node as any, 'logConversationToolCall').mockResolvedValue(undefined);
    const state = {
      metadata: { threadId: 'synthetic-activity-test', agentId: 'probe', activityKeys, options: {} },
      messages: [{ role: 'user', content: 'synthetic fixture' }],
    } as any;
    const provider = {
      getModel: () => 'test',
      getProviderName: () => 'activity-probe',
      getProviderId: () => providerId,
      chatStream: async(_messages: unknown, callbacks: ProviderCallbacks) => {
        await script(callbacks);
        return { content: 'complete', metadata: {} };
      },
    };
    return (node as any).callLLMStreaming(state, [...state.messages], {}, {}, provider);
  }
}

describe('provider transport activity counts', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() });

  it('counts two Codex request boundaries and five tool starts, never their completions', async() => {
    // risk: data accuracy — transport tool starts were previously liveness-only, omitting five real actions.
    const jobKey = 'activity-codex-transport';
    const taskKey = `${ jobKey }#0`;
    RunActivity.begin(jobKey);
    RunActivity.begin(taskKey);
    try {
      await new ProviderTransportFixture().run([jobKey, taskKey], async callbacks => {
        callbacks.onModelRequestStart();
        for (let item = 0; item < 5; item++) {
          const toolUseId = `codex-item-${ item }`;
          callbacks.onToolStarted({ toolUseId, toolName: 'command_execution' });
          callbacks.onToolEvent({ toolUseId, toolName: 'command_execution', resultChars: 1 });
        }
        callbacks.onModelRequestStart();
      }, 'codex');

      expect(RunActivity.actionCount(taskKey)).toBe(7);
      expect(RunActivity.actionCount(jobKey)).toBe(0);
    } finally {
      RunActivity.end(taskKey);
      RunActivity.end(jobKey);
    }
  });

  it('counts three Claude request boundaries and four unique tool starts despite completion and duplicate fallback', async() => {
    // risk: data accuracy — Claude tool_result and repeated full-message tool_use events must not inflate totals.
    const jobKey = 'activity-claude-transport';
    const taskKey = `${ jobKey }#0`;
    const toolUseIds = ['claude-tool-0', 'claude-tool-1', 'claude-tool-2', 'claude-tool-3'];
    RunActivity.begin(jobKey);
    RunActivity.begin(taskKey);
    try {
      await new ProviderTransportFixture().run([jobKey, taskKey], async callbacks => {
        callbacks.onModelRequestStart();
        for (const toolUseId of toolUseIds) {
          callbacks.onToolStarted({ toolUseId, toolName: 'Bash' });
          callbacks.onToolEvent({ toolUseId, toolName: 'Bash', resultChars: 1 });
        }
        callbacks.onToolStarted({ toolUseId: toolUseIds[0]!, toolName: 'Bash' });
        callbacks.onModelRequestStart();
        callbacks.onModelRequestStart();
      }, 'claude');

      expect(RunActivity.actionCount(taskKey)).toBe(7);
      expect(RunActivity.actionCount(jobKey)).toBe(0);
    } finally {
      RunActivity.end(taskKey);
      RunActivity.end(jobKey);
    }
  });
});

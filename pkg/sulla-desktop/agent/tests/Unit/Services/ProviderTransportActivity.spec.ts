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
import { ProviderToolActionRecorder } from '@pkg/agent/services/TurnToolActivity';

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

  it('counts Codex item ids reused by a second exec process as new tool actions', async() => {
    // risk: data accuracy — Codex restarts item_0.. per process; a run-wide dedupe silently dropped every later turn's tools.
    const jobKey = 'activity-codex-reused-ids';
    const taskKey = `${ jobKey }#0`;
    RunActivity.begin(jobKey);
    RunActivity.begin(taskKey);
    try {
      const fixture = new ProviderTransportFixture();
      for (let stream = 0; stream < 2; stream++) {
        await fixture.run([jobKey, taskKey], async callbacks => {
          for (let item = 0; item < 4; item++) {
            const toolUseId = `item_${ item }`;
            callbacks.onToolStarted({ toolUseId, toolName: 'command_execution' });
            callbacks.onToolEvent({ toolUseId, toolName: 'command_execution', resultChars: 1 });
          }
          await new Promise(resolve => setTimeout(resolve, 0));
        }, 'codex');
      }

      expect(RunActivity.actionCount(taskKey)).toBe(8);
      // A provider transcript completion must not overwrite the safe tool label.
      expect(RunActivity.lastAction(taskKey)?.label).toBe('shell');
    } finally {
      RunActivity.end(taskKey);
      RunActivity.end(jobKey);
    }
  });

  it('counts a repeated provider id once within one stream but again in a new stream', () => {
    // risk: data accuracy — Claude full-message fallback repeats tool_use ids inside one stream.
    const recorded: Array<string | undefined> = [];
    const sink = { recordActionForMetadata: (_m: unknown, action: string, _l: unknown, id?: string) => { if (action === 'tool_start') recorded.push(id) } };
    const first = new ProviderToolActionRecorder({}, sink as any, 'stream-a');
    first.started('toolu_1', 'bash');
    first.started('toolu_1', 'bash');
    const second = new ProviderToolActionRecorder({}, sink as any, 'stream-b');
    second.started('toolu_1', 'bash');

    expect(recorded).toEqual(['provider:stream-a:toolu_1', 'provider:stream-b:toolu_1']);
  });
});

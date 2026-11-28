// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { expect, it } from 'vitest';
import { ref } from 'vue';

import '../../Support/TestHomeEnv';

import { ToolExecutor, type ToolExecutorContext } from '../../../controllers/ToolExecutor';
import { createMessageDispatcher } from '../../../database/models/MessageDispatcher';
import { TurnTiming } from '../../../services/TurnTiming';
import type { BaseThreadState } from '../../../nodes/Graph';
import type { ChatMessage } from '../../../database/registry/AgentPersonaRegistry';

class TestClock {
  constructor(private value = 5_000) {}
  epochNow(): number { return this.value }
  now(): number { return this.value }
  advance(ms: number): void { this.value += ms }
}

// risk: timing persistence and transcript compatibility — safe numeric timings must persist without changing the existing call/result event payloads.
it('persists per-turn tool timing while preserving the existing transcript event shape', async() => {
  const clock = new TestClock();
  const turnLog: string[] = [];
  const timing = new TurnTiming({
    clock,
    perfLog: { log: line => turnLog.push(line) },
    runId: 'run-persisted', surface: 'chat', provider: 'codex', model: 'codex-fixture', threadId: 'thread-step-persist', startedAtMs: 5_000,
  });
  const progressEvents: any[] = [];
  const messages = ref<ChatMessage[]>([]).value;
  const dispatcher = createMessageDispatcher();
  const dispatchContext = {
    messages,
    graphRunning: ref(false), waitingForUser: ref(false), stopReason: ref(null), currentActivity: ref(''),
    registry: {} as any,
    toolRunIdToMessageId: new Map<string, string>(), speakListeners: [],
    setThreadId() {}, getThreadId: () => 'thread-step-persist', handleTokenInfo() {}, removeAsset() {},
  } as any;
  const state = {
    metadata: { wsChannel: 'agent-fixture', threadId: 'thread-step-persist', runId: 'run-persisted', toolStepProvider: 'codex', turnTiming: timing },
    messages: [],
  } as unknown as BaseThreadState;
  const executor = new ToolExecutor({
    nodeId: 'node-fixture', nodeName: 'Fixture', currentNodeRunContext: null,
    wsChatMessage: async() => true, bumpStateVersion() {},
  } as ToolExecutorContext, undefined, clock);
  Object.defineProperty(executor, 'dispatchToWebSocket', {
    configurable: true,
    value: async(_channel: string, message: any) => {
      progressEvents.push(message);
      dispatcher.dispatch(dispatchContext, 'agent-fixture', 'thread-step-persist', message);
      return true;
    },
  });

  const args = { command: '/usr/bin/git status --porcelain', cwd: '/private/synthetic-workspace' };
  await executor.emitToolCallEvent(state, 'provider-step-1', 'command_execution', args, 'provider');
  clock.advance(42);
  await executor.emitToolResultEvent(state, 'provider-step-1', true, undefined, { stdout: 'clean' });

  expect(progressEvents).toHaveLength(2);
  expect(progressEvents[0].data).toMatchObject({ phase: 'tool_call', toolName: 'command_execution', args, kind: 'provider' });
  expect(progressEvents[0].data).not.toHaveProperty('stepId');
  expect(progressEvents[0].data).not.toHaveProperty('safeLabel');
  expect(progressEvents[1].data).toMatchObject({ phase: 'tool_result', toolRunId: 'provider-step-1', result: { stdout: 'clean' } });
  expect(progressEvents[1].data).not.toHaveProperty('durationMs');

  const mcpArgs = { query: 'SYNTHETIC_PRIVATE_QUERY' };
  await executor.emitToolCallEvent(state, 'provider-mcp-step', 'mcp__private-server__files_search', mcpArgs, 'provider');
  clock.advance(7);
  await executor.emitToolResultEvent(state, 'provider-mcp-step', true, undefined, { value: 'SYNTHETIC_PRIVATE_RESULT' });

  expect(progressEvents).toHaveLength(4);
  expect(progressEvents[2].data).toMatchObject({
    phase: 'tool_call', toolName: 'mcp__files_search', args: mcpArgs, kind: 'provider',
  });
  expect(progressEvents[2].data.toolName).not.toContain('private-server');
  expect(progressEvents[3].data).toMatchObject({
    phase: 'tool_result', toolRunId: 'provider-mcp-step', result: { value: 'SYNTHETIC_PRIVATE_RESULT' },
  });

  expect(messages).toHaveLength(2);
  expect(messages[0].kind).toBe('tool');
  expect(messages[0].toolCard?.args).toEqual(args);
  expect(JSON.parse(String(messages[0].toolCard?.output))).toEqual({ stdout: 'clean' });
  expect((messages[0] as any).meta?.step).toBeUndefined();
  expect(messages[1].toolCard?.toolName).toBe('mcp__files_search');
  expect(messages[1].toolCard?.args).toEqual(mcpArgs);
  expect(JSON.parse(String(messages[1].toolCard?.output))).toEqual({ value: 'SYNTHETIC_PRIVATE_RESULT' });

  timing.finish('ok');
  const record = JSON.parse(turnLog[0].replace(/^\[TurnTiming\] /, ''));
  expect(record.toolSteps).toEqual([
    { name: 'shell', source: 'codex_cli', startMs: 0, endMs: 42, durationMs: 42, ok: true },
    { name: 'files_search', source: 'mcp', startMs: 42, endMs: 49, durationMs: 7, ok: true },
  ]);
  expect(turnLog[0]).not.toMatch(/\/usr\/bin\/git|private\/synthetic-workspace|stdout|clean|private-server|SYNTHETIC_PRIVATE_QUERY|SYNTHETIC_PRIVATE_RESULT/);
});

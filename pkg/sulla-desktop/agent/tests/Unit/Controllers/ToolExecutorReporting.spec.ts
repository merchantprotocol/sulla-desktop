// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';

import { expect, it, vi } from 'vitest';

import { ToolExecutor, type ToolExecutorContext } from '@pkg/agent/controllers/ToolExecutor';
import type { BaseThreadState } from '@pkg/agent/nodes/Graph';

/**
 * A complete thread state whose metadata carries only the routing fields a test sets.
 * parentWsChannel is written by the delegation path but not declared on the metadata type;
 * ToolExecutor reads it from the runtime object.
 */
class ThreadStateFixture {
  static create(routing: Partial<BaseThreadState['metadata']> & { parentWsChannel?: string }): BaseThreadState {
    return {
      messages: [],
      metadata:  {
        action: 'use_tools', threadId: '', wsChannel: '', llmModel: '', llmLocal: false,
        cycleComplete: false, waitingForUser: false, isSubAgent: false, subAgentDepth: 0, options: {},
        currentNodeId: '', consecutiveSameNode: 0, iterations: 0, revisionCount: 0, maxIterationsReached: false,
        memory:   { knowledgeBaseContext: '', chatSummariesContext: '' },
        subGraph: { state: 'completed', name: 'hierarchical', prompt: '', response: '' },
        finalSummary: '', finalState: 'running', returnTo: null,
        ...routing,
      },
    };
  }
}

// risk: data accuracy — tool outputs must not be replaced by a size-limited preview before the chat event is sent.
it('sends the complete tool result and error through the WebSocket event', async() => {
  const deliveries: unknown[] = [];
  const executor = new ToolExecutor({} as ToolExecutorContext);
  Object.defineProperty(executor, 'dispatchToWebSocket', {
    configurable: true,
    value: async(_channel: string, message: unknown) => { deliveries.push(message); return true; },
  });
  const output = `FULL_TOOL_OUTPUT:${ 'x'.repeat(60_000) }`;
  const error = 'FULL_TOOL_ERROR';
  const state = ThreadStateFixture.create({ wsChannel: 'fixture', threadId: 'fixture-thread', parentWsChannel: 'fixture-parent', parentConversationId: 'parent-thread' });

  await executor.emitToolResultEvent(state, 'fixture-tool-call', false, error, output);

  expect(deliveries).toHaveLength(2);
  expect(deliveries[0]).toMatchObject({
    type: 'progress',
    data: { phase: 'tool_result', toolRunId: 'fixture-tool-call', success: false, error, result: output },
  });
  expect(deliveries[1]).toMatchObject({
    type: 'progress',
    data: { phase: 'tool_result', toolRunId: 'fixture-tool-call', success: false, error, result: output, thread_id: 'parent-thread' },
  });
});

// risk: data loss — the parent may receive a pointer only after the payload writer confirms the associated thread.
it('sends only the confirmed pointer to the parent once the durable write is acknowledged', async() => {
  const deliveries: any[] = [];
  const executor = new ToolExecutor({} as ToolExecutorContext);
  Object.defineProperty(executor, 'dispatchToWebSocket', {
    configurable: true,
    value: async(_channel: string, message: unknown) => { deliveries.push(message); return true; },
  });
  const output = `FULL_TOOL_OUTPUT:${ 'x'.repeat(60_000) }`;
  const state = ThreadStateFixture.create({ wsChannel: 'child', threadId: 'child-thread', parentWsChannel: 'parent', parentConversationId: 'parent-thread' });

  await executor.emitToolResultEvent(state, 'fixture-tool-call', true, undefined, output, 'child-conversation');

  expect(deliveries[0].data).toMatchObject({ result: output, payloadThreadId: 'child-conversation', payloadPersisted: true });
  expect(deliveries[1].data).toMatchObject({ thread_id: 'parent-thread', payloadThreadId: 'child-conversation', payloadPersisted: true });
  expect(deliveries[1].data).not.toHaveProperty('result');
});

// risk: context cost — model-bound results must retain the existing 5,000-character cap.
it('caps long model-bound tool output at 5,000 characters while chat events remain full', async() => {
  const executor = new ToolExecutor({
    nodeId: 'fixture-node', nodeName: 'Fixture', currentNodeRunContext: null,
    wsChatMessage: async() => true, bumpStateVersion() {},
  });
  const state = ThreadStateFixture.create({ threadId: 'fixture-thread' });
  const output = `FULL_PERSISTED_OUTPUT:${ 'x'.repeat(12_000) }:OUTPUT_END`;

  await executor.appendToolResultMessage(state, 'fixture_tool', {
    toolName: 'fixture_tool', toolCallId: 'fixture-call', success: true, result: output,
  });

  const saved = state.messages[0];
  expect(saved.content).toEqual([expect.objectContaining({
    type: 'tool_result', tool_use_id: 'fixture-call',
    content: `tool: fixture_tool\nresult:\n${ output.slice(0, 5000) }...`,
  })]);
  const [block] = Array.isArray(saved.content) ? saved.content : [];
  expect(block?.type === 'tool_result' ? block.content : undefined).not.toContain('OUTPUT_END');
});

// risk: context cost — screenshots above the 500 KB model cap use text fallback instead of inline image data.
it('keeps a 600 KB screenshot on the chat path but falls back to the model text reference', async() => {
  const executor = new ToolExecutor({
    nodeId: 'fixture-node', nodeName: 'Fixture', currentNodeRunContext: null,
    wsChatMessage: async() => true, bumpStateVersion() {},
  });
  const state = ThreadStateFixture.create({ threadId: 'fixture-thread' });
  const screenshotBase64 = 'FULL_SCREENSHOT:' + 'x'.repeat(600_000);
  const fullResult = { text: 'Screenshot reference: /tmp/fixture-screenshot.png', screenshotBase64, screenshotMediaType: 'image/png' };
  const deliveries: unknown[] = [];
  Object.defineProperty(executor, 'dispatchToWebSocket', {
    configurable: true,
    value: async(_channel: string, message: unknown) => { deliveries.push(message); return true; },
  });
  const stateWithChannel = ThreadStateFixture.create({ wsChannel: 'fixture', threadId: 'fixture-thread' });

  await executor.emitToolResultEvent(stateWithChannel, 'fixture-screenshot-call', true, undefined, fullResult);
  await executor.appendToolResultMessage(state, 'fixture_screenshot', {
    toolName: 'fixture_screenshot', toolCallId: 'fixture-screenshot-call', success: true,
    result: fullResult,
  });

  const modelToolResult = state.messages[0].content[0] as any;
  expect(typeof modelToolResult.content).toBe('string');
  expect(modelToolResult.content).toContain('Screenshot reference: /tmp/fixture-screenshot.png');
  expect(modelToolResult.content).toContain('[screenshot dropped: 600016 bytes exceeds inline cap');
  expect(modelToolResult.content).not.toContain(screenshotBase64);
  expect(deliveries[0]).toMatchObject({
    type: 'progress', data: { phase: 'tool_result', result: fullResult },
  });
});

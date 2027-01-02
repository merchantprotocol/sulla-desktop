// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { expect, it } from 'vitest';

import { CodexToolEventEmitter } from '@pkg/agent/languagemodels/codexToolEvents';
import { ToolCallOutcomeClassifier } from '@pkg/agent/services/ToolCallOutcomeClassifier';
import { SafeToolLabel } from '../../../services/TurnTiming';

// risk: data accuracy — Codex command/MCP inputs, outputs and errors must reach chat without substitution or truncation.
it('forwards the full command and MCP tool payloads from completed Codex items', () => {
  const emitter = new CodexToolEventEmitter();
  const output = `FULL_CODEX_OUTPUT:${ 'x'.repeat(55_000) }`;
  const command = `FULL_CODEX_COMMAND:${ 'y'.repeat(300) }`;
  const commandItem = {
    item_type: 'command_execution', id: 'command-call', command, cwd: '/fixture',
    aggregated_output: output, stderr: 'FULL_CODEX_STDERR', exit_code: 1,
  };
  const commandEvents: unknown[] = [];
  emitter.emit('item.completed', commandItem, event => commandEvents.push(event));
  const commandEvent = commandEvents[0] as any;
  expect(commandEvent).toMatchObject({
    toolUseId: 'command-call', toolName: 'command_execution',
    input: { command, cwd: '/fixture' }, result: output, error: 'FULL_CODEX_STDERR', isError: true,
  });
  expect(commandEvent?.resultChars).toBe(output.length);

  const result = { content: 'FULL_MCP_RESULT', rows: [1, 2, 3] };
  const error = 'FULL_MCP_ERROR';
  const mcpItem = {
    item_type: 'mcp_tool_call', id: 'mcp-call', server: 'sulla', tool: 'memory_search',
    arguments: { query: 'FULL_MCP_ARGUMENT' }, result, error, status: 'failed',
  };
  const delivered: unknown[] = [];
  emitter.emit('item.completed', mcpItem, event => delivered.push(event));
  expect(delivered).toEqual([expect.objectContaining({
    toolUseId: 'mcp-call', toolName: 'sulla/memory_search',
    input: { query: 'FULL_MCP_ARGUMENT' }, result, error, isError: true,
  })]);
});

// risk: data accuracy — successful stdout must not disappear when the same command also writes stderr.
it('preserves stdout and stderr together when Codex has no aggregate output', () => {
  const emitter = new CodexToolEventEmitter();
  const streams = { stdout: 'FULL_STDOUT', stderr: 'FULL_STDERR' };
  let event: unknown;
  emitter.emit('item.completed', { item_type: 'command_execution', id: 'streams', ...streams, exit_code: 1 }, value => { event = value });
  expect(event).toMatchObject({ result: streams, error: 'FULL_STDERR', isError: true, resultChars: JSON.stringify(streams).length });
});

it('retains the named MCP server/tool emitted by Codex as a safe tool label', () => {
  // risk: Codex MCP calls become generic shell labels after the provider item is normalized
  const emitter = new CodexToolEventEmitter();
  const item = {
    item_type: 'mcp_tool_call', id: 'mcp-call', server: 'sulla-native', tool: 'browse_tools',
    arguments: { query: 'synthetic-private-argument' },
  };
  const started = emitter.started(item);
  expect(started).toMatchObject({ toolUseId: 'mcp-call', toolName: 'sulla-native/browse_tools' });
  expect(SafeToolLabel.forNamedTool(started?.toolName)).toBe('sulla-native/browse_tools');
});

// risk: data accuracy — successful MCP responses must not become failed tool calls, and actual provider errors must remain visible.
it('omits null MCP errors while preserving provider and MCP failures', () => {
  const emitter = new CodexToolEventEmitter();
  const classifier = new ToolCallOutcomeClassifier();
  const result = { content: [{ type: 'text', text: 'synthetic result' }] };
  const successful: unknown[] = [];
  emitter.emit('item.completed', {
    item_type: 'mcp_tool_call', id: 'mcp-null-error', server: 'sulla-native', tool: 'browse_tools',
    result, error: null, status: 'completed',
  }, event => successful.push(event));

  expect(successful).toHaveLength(1);
  const success = successful[0] as { result: unknown; error?: string; isError?: boolean };
  expect(success.result).toEqual(result);
  expect(success.error).toBeUndefined();
  expect(success.isError).toBeUndefined();
  const loggedSuccess = success.error === undefined ? success.result : { result: success.result, error: success.error };
  expect(loggedSuccess).not.toHaveProperty('error');
  expect(classifier.isFailed(loggedSuccess)).toBe(false);

  for (const [error, message] of [
    ['MCP request denied', 'MCP request denied'],
    [{ message: 'structured MCP failure', code: 'DENIED' }, 'structured MCP failure'],
    [{ code: 'E_DENIED' }, 'E_DENIED'],
  ] as const) {
    const failures: unknown[] = [];
    emitter.emit('item.completed', {
      item_type: 'mcp_tool_call', id: 'mcp-real-error', result, error, status: 'completed',
    }, event => failures.push(event));
    expect(failures[0]).toMatchObject({ error: expect.stringContaining(message), isError: true });
    expect(classifier.isFailed(failures[0])).toBe(true);
  }

  const mcpFailure: unknown[] = [];
  const errorResult = { isError: true, content: [{ type: 'text', text: 'tool returned an MCP error' }] };
  emitter.emit('item.completed', {
    item_type: 'mcp_tool_call', id: 'mcp-result-error', result: errorResult, status: 'completed',
  }, event => mcpFailure.push(event));
  expect(mcpFailure[0]).toMatchObject({ result: errorResult, isError: true, error: expect.stringContaining('tool returned an MCP error') });
  expect(classifier.isFailed(mcpFailure[0])).toBe(true);
});

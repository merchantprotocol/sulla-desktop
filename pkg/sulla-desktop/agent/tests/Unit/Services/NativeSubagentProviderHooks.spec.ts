// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { NativeSubagentActivityRegistry } from '../../../app/Services/NativeSubagentActivityRegistry';
import { antigravityToolProtocol } from '../../../languagemodels/antigravityToolProtocol';
import { NativeSubagentToolClassifier } from '../../../languagemodels/NativeSubagentToolClassifier';
import { NativeSubagentTurnTracker } from '../../../languagemodels/NativeSubagentTurnTracker';

function promptingAntigravityProtocol(containerized = false) {
  const protocol = antigravityToolProtocol({
    mcpSession: { url: 'http://127.0.0.1:1/mcp', header: 'synthetic' },
    ...(containerized ? { containerRuntime: { mcpUrl: 'http://127.0.0.1:2/mcp', workspaceRoot: '/workspace' } } : {}),
  } as any, 'synthetic prompt', () => {}, () => {});
  protocol.start();
  protocol.receive({ jsonrpc: '2.0', id: 1, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
  protocol.receive({ jsonrpc: '2.0', id: 2, result: { sessionId: 'session' } });
  return protocol;
}

const toolCall = (status: string, extra: Record<string, unknown> = {}) => ({ method: 'session/update', params: { sessionId: 'session', update: {
  sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update', toolCallId: 'call-1', status, ...extra,
} } });

describe('native sub-agent provider hooks', () => {
  it('never marks a policy-denied Antigravity invoke_subagent as a sub-agent, in or out of a container', () => {
    for (const containerized of [false, true]) {
      const started = promptingAntigravityProtocol(containerized).receive(toolCall('in_progress', {
        rawInput: { ToolName: 'invoke_subagent', subagent_type: 'Explore', description: 'Inspect code', prompt: 'SYNTHETIC_SECRET' },
      }));
      expect(started.toolState).toMatchObject({ toolUseId: 'call-1', toolName: 'invoke_subagent', status: 'started' });
      expect(started.toolState).not.toHaveProperty('subagent');
    }
  });

  it('marks an allowed container sub-agent call with label fields only, never the prompt, and only on start', () => {
    const protocol = promptingAntigravityProtocol(true);
    const started = protocol.receive(toolCall('in_progress', {
      rawInput: { ToolName: 'run_subagent', role: 'Reviewer', description: 'Review diff', prompt: 'SYNTHETIC_SECRET' },
    }));
    expect(started.toolState).toMatchObject({ toolName: 'run_subagent', status: 'started', subagent: { role: 'Reviewer', description: 'Review diff' } });
    expect(new NativeSubagentToolClassifier().classify('antigravity', started.toolState!.toolName, started.toolState!.subagent))
      .toMatchObject({ role: 'Reviewer', label: 'Review diff' });
    expect(JSON.stringify(started.toolState)).not.toContain('SYNTHETIC_SECRET');

    const unrelated = protocol.receive({ ...toolCall('in_progress', { rawInput: { ToolName: 'run_command', description: 'ls' } }) });
    expect(unrelated.toolState).not.toHaveProperty('subagent');

    const finished = protocol.receive(toolCall('failed'));
    expect(finished.toolState).toMatchObject({ toolUseId: 'call-1', status: 'failed' });
    expect(finished.toolState).not.toHaveProperty('subagent');
  });

  it('never registers a call the provider tool policy denies', () => {
    const registry = new NativeSubagentActivityRegistry(() => 1);
    const tracker = new NativeSubagentTurnTracker(registry, new NativeSubagentToolClassifier(), 'claude-code', 'thread', 'turn', name => name !== 'Task');
    tracker.onStart('denied', 'Task', { subagent_type: 'Plan' });
    tracker.onEnd('denied', true);
    tracker.onStart('allowed', 'Agent', { subagent_type: 'Explore' });

    expect(registry.list().map(row => [row.invocationId, row.state])).toEqual([['allowed', 'working']]);
  });

  it('tracks a provider turn: start, error result, and turn-end settlement of anything still working', () => {
    let now = 1;
    const registry = new NativeSubagentActivityRegistry(() => now);
    const tracker = new NativeSubagentTurnTracker(registry, new NativeSubagentToolClassifier(), 'claude-code', 'thread', 'turn');

    tracker.onStart('read-1', 'Read', { file_path: '/x' });
    tracker.onStart('agent-1', 'Agent', { subagent_type: 'Explore', description: 'Find call sites', prompt: 'SYNTHETIC_SECRET' });
    tracker.onStart('agent-2', 'Task', { subagent_type: 'Plan', description: 'Plan change' });
    now = 5;
    tracker.onEnd('agent-1', true);
    tracker.onEnd('read-1', false);
    now = 9;
    tracker.settle('stopped');

    expect(registry.list().map(row => [row.invocationId, row.state, row.role, row.label, row.turnId])).toEqual([
      ['agent-1', 'failed', 'Explore', 'Find call sites', 'turn'],
      ['agent-2', 'stopped', 'Plan', 'Plan change', 'turn'],
    ]);
    expect(JSON.stringify(registry.list())).not.toContain('SYNTHETIC_SECRET');
  });

  it('ignores calls without a parent thread and never touches other turns when settling', () => {
    const registry = new NativeSubagentActivityRegistry(() => 1);
    new NativeSubagentTurnTracker(registry, new NativeSubagentToolClassifier(), 'antigravity', undefined, 'turn-x')
      .onStart('call', 'invoke_subagent', { agent: 'Explore' });
    const other = new NativeSubagentTurnTracker(registry, new NativeSubagentToolClassifier(), 'antigravity', 'thread', 'turn-a');
    other.onStart('a', 'invoke_subagent', { agent: 'Explore' });
    new NativeSubagentTurnTracker(registry, new NativeSubagentToolClassifier(), 'antigravity', 'thread', 'turn-b').settle('failed');

    expect(registry.list().map(row => [row.invocationId, row.state])).toEqual([['a', 'working']]);
  });

  it('settles results it never saw as stopped when the turn resolves or aborts, and failed when the run rejects', async() => {
    const registry = new NativeSubagentActivityRegistry(() => 1);
    const tracker = (turnId: string) => {
      const turn = new NativeSubagentTurnTracker(registry, new NativeSubagentToolClassifier(), 'cli', 'thread', turnId);
      turn.onStart(turnId, 'run_subagent', { role: 'Reviewer' });
      return turn;
    };
    const aborted = new AbortController();
    aborted.abort();

    await expect(tracker('ok').run(undefined, Promise.resolve('text'))).resolves.toBe('text');
    await expect(tracker('abort').run(aborted.signal, Promise.reject(new Error('aborted')))).rejects.toThrow('aborted');
    await expect(tracker('crash').run(undefined, Promise.reject(new Error('exit 1')))).rejects.toThrow('exit 1');

    expect(registry.list().map(row => [row.invocationId, row.state])).toEqual([['ok', 'stopped'], ['abort', 'stopped'], ['crash', 'failed']]);
  });
});

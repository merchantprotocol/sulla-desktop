// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { NativeSubagentActivityRegistry } from '../../../app/Services/NativeSubagentActivityRegistry';
import { NativeSubagentToolClassifier } from '../../../languagemodels/NativeSubagentToolClassifier';

describe('NativeSubagentActivityRegistry', () => {
  it('keys invocations by thread and id, refines a working row without resetting its start time, and excludes prompt/tool data', () => {
    let now = 100;
    const registry = new NativeSubagentActivityRegistry(() => now);
    registry.start({ threadId: 'thread-a', invocationId: 'call-1', provider: 'claude-code', role: '  Explore\n files ', label: '' });
    now = 125;
    registry.start({ threadId: 'thread-a', invocationId: 'call-1', provider: 'claude-code', role: 'Explore', label: '  Inspect\tproject  ', turnId: 'turn-1' });
    registry.start({ threadId: 'thread-b', invocationId: 'call-1', provider: 'claude-code', role: 'Review', label: 'Review files' });

    const rows = registry.list();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ threadId: 'thread-a', invocationId: 'call-1', role: 'Explore files', label: 'Inspect project', startedAt: 100, lastActivityAt: 125, turnId: 'turn-1' });
    expect(rows[1].threadId).toBe('thread-b');
    expect(JSON.stringify(rows)).not.toContain('prompt');
    expect(JSON.stringify(rows)).not.toContain('SYNTHETIC_SECRET');
  });

  it('bounds entries by evicting completed rows first and prunes terminal rows past TTL', () => {
    let now = 0;
    const registry = new NativeSubagentActivityRegistry(() => now, { maxEntries: 2, terminalTtlMs: 50 });
    registry.start({ threadId: 'thread', invocationId: 'done', provider: 'cli', label: 'done' });
    registry.complete('thread', 'done', 'done');
    now = 10;
    registry.start({ threadId: 'thread', invocationId: 'active', provider: 'cli', label: 'active' });
    registry.start({ threadId: 'thread', invocationId: 'new', provider: 'cli', label: 'new' });
    expect(registry.list().map(row => row.invocationId)).toEqual(['active', 'new']);

    now = 70;
    registry.complete('thread', 'active', 'failed');
    now = 121;
    // Working entries are settled by their provider turn, never aged out by the terminal TTL.
    expect(registry.list().map(row => row.invocationId)).toEqual(['new']);
  });

  it('settles only working entries for the requested turn and emits changes', () => {
    let now = 10;
    const registry = new NativeSubagentActivityRegistry(() => now);
    let changes = 0;
    registry.onChange(() => { changes++; });
    registry.start({ threadId: 'thread', invocationId: 'first', provider: 'codex', turnId: 'turn-a' });
    registry.start({ threadId: 'thread', invocationId: 'second', provider: 'codex', turnId: 'turn-b' });
    now = 15;
    registry.settleTurn('thread', 'turn-a', 'stopped');

    expect(registry.list().map(row => [row.invocationId, row.state])).toEqual([['first', 'stopped'], ['second', 'working']]);
    expect(changes).toBe(3);
  });
});

describe('NativeSubagentToolClassifier', () => {
  it('recognizes Claude Agent/Task and excludes task management and Sulla MCP tools', () => {
    const classifier = new NativeSubagentToolClassifier();
    expect(classifier.classify('claude-code', 'Agent', { subagent_type: 'Explore', description: 'Find call sites', prompt: 'SYNTHETIC_SECRET' }))
      .toMatchObject({ role: 'Explore', label: 'Find call sites' });
    expect(classifier.classify('claude-code', 'tAsK', { type: 'Plan', name: 'Plan changes' })).not.toBeNull();
    for (const name of ['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TaskOutput', 'TaskStop', 'mcp__sulla-native__spawn_agent']) {
      expect(classifier.classify('claude-code', name, { description: 'not a native subagent' })).toBeNull();
    }
  });

  it('recognizes provider invoke_subagent calls, rejects Sulla spawn_agent, and never promotes prompt text to a label', () => {
    const classifier = new NativeSubagentToolClassifier();
    expect(classifier.classify('antigravity', 'invoke_subagent', { agent: 'Explore', description: 'Inspect source', prompt: 'SYNTHETIC_SECRET' }))
      .toMatchObject({ role: 'Explore', label: 'Inspect source' });
    expect(classifier.classify('cli', 'run_subagent', { role: 'Reviewer', instructions: 'SYNTHETIC_SECRET' }))
      .toMatchObject({ role: 'Reviewer' });
    expect(classifier.classify('cli', 'spawn_agent', { name: 'Sulla job' })).toBeNull();
    expect(classifier.classify('cli', 'mcp__sulla-native__invoke_subagent', { name: 'tool' })).toBeNull();
  });
});

// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { AgentRuntimeWorkloads } from '@pkg/agent/services/AgentRuntimeWorkloads';

describe('AgentRuntimeWorkloads', () => {
  // Story: Liveness and egress watchers see both sandboxed-agent and shared-workspace containers
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-b
  // Catches: a watcher dropping shared-workspace containers (or accepting unrelated workloads)
  it('ALL matches agent and shared-workspace labels only', () => {
    const all = AgentRuntimeWorkloads.ALL;
    expect(all.matchesLabels({ 'com.sulla.workload': 'agent' })).toBe(true);
    expect(all.matchesLabels({ 'com.sulla.workload': 'shared-workspace' })).toBe(true);
    expect(all.matchesLabels({ 'com.sulla.workload': 'memory-writer' })).toBe(false);
    expect(all.matchesLabels({})).toBe(false);
    expect(all.matchesLabels(undefined)).toBe(false);
    expect(all.matchesLabels({ 'com.sulla.workload': 5 })).toBe(false);
    expect(all.keyFilter).toBe('label=com.sulla.workload');
  });

  // Story: Workload values that reach docker filters and a guest shell regex can't carry injection
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-b
  // Catches: an empty or unsafe workload value accepted
  it('rejects an empty set and unsafe values', () => {
    expect(() => new AgentRuntimeWorkloads([])).toThrow();
    for (const bad of ['', 'a|b', 'x;rm', 'Agent', '-lead', 'a b', "a'b"]) {
      expect(() => new AgentRuntimeWorkloads([bad])).toThrow();
    }
    expect(new AgentRuntimeWorkloads(['agent', 'shared-workspace']).shellAlternation).toBe('agent|shared-workspace');
  });
});

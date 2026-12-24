// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

const sources = vi.hoisted(() => ({ jobs: [] as any[], threads: [] as any[] }));
vi.mock('@pkg/agent/tools/agents/jobRegistry', () => ({ getLiveJobsForRoster: async () => sources.jobs }));
vi.mock('@pkg/agent/services/GraphRegistry', () => ({
  GraphRegistry: { findThreadsByChannel: (channel: string) => sources.threads.filter(t => t.channel === channel) },
}));

import { ActiveAgentsRegistry, type ActiveAgent } from '@pkg/agent/services/ActiveAgentsRegistry';

class Registry extends ActiveAgentsRegistry {
  async getAllAgents(): Promise<ActiveAgent[]> { return [] }
  async buildHumanPresence(): Promise<string> { return '' }
}

// Story: The roster shows one Heartbeat, not a pile of heartbeat_<timestamp> managers
// Asked: 2026-12-23 · Source: Jonathon via PO brief (Heartbeat is a singleton)
// Catches: every Heartbeat child job adding its own legacy "Manager heartbeat@heartbeat#heartbeat_<ts>" row
describe('roster lists Heartbeat once', () => {
  it('collapses legacy heartbeat manager rows from many child jobs into one stable entry', async () => {
    sources.threads = [];
    sources.jobs = ['heartbeat_1798061947341', 'heartbeat_1798066145734', 'heartbeat_1798074610587'].map((parentThreadId, i) => ({
      jobId: `job-${ i }`, status: 'running', createdAt: i, parentAgentId: 'heartbeat', parentChannel: 'heartbeat', parentThreadId,
      tasks: [{ threadId: `child-${ i }`, label: `Worker ${ i }`, agentId: 'worker', status: 'running' }],
    }));
    const roster = await new Registry().buildCompactRoster();
    const heartbeatRows = roster.match(/@heartbeat#\S+/g) ?? [];
    expect(heartbeatRows).toEqual(['@heartbeat#heartbeat']);
    expect(roster).not.toMatch(/heartbeat_\d+/);
  });

  // Catches: Heartbeat's default workers (channel heartbeat) showing up as extra "heartbeat@heartbeat#..." instances, so agents think several Heartbeats exist
  it('lists Heartbeat child workers as workers, never as heartbeat instances', async () => {
    sources.threads = [];
    sources.jobs = [{
      jobId: 'job-9', status: 'running', createdAt: 1, parentAgentId: 'heartbeat', parentChannel: 'heartbeat', parentThreadId: 'heartbeat',
      tasks: [{ threadId: 'child-abc', label: 'Triage inbox', agentId: 'heartbeat', status: 'running' }],
    }];
    const roster = await new Registry().buildCompactRoster();
    expect(roster).toContain('Triage inbox · heartbeat worker #child-abc');
    expect(roster).not.toContain('@heartbeat#child-abc');
  });
});

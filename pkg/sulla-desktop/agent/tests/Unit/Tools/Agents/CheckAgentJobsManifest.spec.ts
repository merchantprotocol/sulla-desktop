// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { agentToolManifests } from '../../../../tools/agents/manifests';
import { ToolRegistry } from '../../../../tools/registry';

describe('check_agent_jobs registered manifest', () => {
  it('preserves view tree through registered-tool validation and reaches the worker', async() => {
    // risk: schema validation silently drops tree view and makes fleet hierarchy unreachable
    const registry = new ToolRegistry();
    registry.registerManifests(agentToolManifests.filter(manifest => manifest.name === 'check_agent_jobs'));
    const tool = await registry.createToolForCategory('agents', 'check_agent_jobs');
    tool.fleet = { list: async() => [{ jobId: 'manager', status: 'running', createdAt: '2026-11-05T12:00:00.000Z', finishedAt: null, parentThreadId: 'root', parentJobId: null, parentTaskIndex: null, rootThreadId: 'root', tasks: [] }] };
    tool.setState({ metadata: { threadId: 'root' } });
    const validated = tool.parseInput({ view: 'tree' });
    const response = await tool._validatedCall(validated);
    expect(validated).toMatchObject({ scope: 'mine', view: 'tree' });
    expect(response.successBoolean).toBe(true);
    // Output now also carries paging metadata (total/nextCursor/maxBytes); the story is that tree view reaches the worker.
    expect(JSON.parse(response.responseString)).toMatchObject({ count: 0, tasks: [] });
  });
});

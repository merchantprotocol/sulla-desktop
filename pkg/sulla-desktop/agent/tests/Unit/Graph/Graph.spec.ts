// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { Graph, type NodeResult } from '../../../nodes/Graph';

vi.mock('../../../nodes/AgentNode', () => ({}));
vi.mock('../../../nodes/HeartbeatNode', () => ({}));
vi.mock('../../../nodes/InputHandlerNode', () => ({}));
vi.mock('../../../nodes/SubconsciousAgentNode', () => ({}));
vi.mock('../../../controllers/PlaybookController', () => ({
  PlaybookController: class {
    async processWorkflowPlaybook<T>(state: T): Promise<T> { return state }
  },
}));
vi.mock('../../../database/models/SullaSettingsModel', () => ({}));
vi.mock('../../../services/ConversationLogger', () => ({}));
vi.mock('../../../services/WebSocketClientService', () => ({
  getWebSocketClientService: () => ({ send: vi.fn() }),
}));

describe('Graph', () => {
  it.each(['agent', 'action'])('lets %s finish after more than 40 consecutive executions', async(nodeId) => {
    const state = { metadata: { iterations: 0, consecutiveSameNode: 0 } };
    const execute = vi.fn(async(current: typeof state): Promise<NodeResult<typeof state>> => ({
      state:    current,
      decision: { type: current.metadata.consecutiveSameNode === 45 ? 'end' : 'continue' },
    }));
    const graph = new Graph<typeof state>()
      .addNode({ id: nodeId, name: nodeId, execute })
      .setEntryPoint(nodeId);

    const result = await graph.execute(state);

    expect(execute).toHaveBeenCalledTimes(46);
    expect(result.metadata.consecutiveSameNode).toBe(0);
  });
});

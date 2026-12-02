// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

const fixtures = vi.hoisted(() => ({
  savedState: undefined as any,
  filesRequest: vi.fn(),
}));

vi.mock('electron', () => ({}));
vi.mock('@pkg/agent/nodes/Graph', () => ({
  createAgentGraph: () => ({ graph: 'agent-fixture' }),
  createHeartbeatGraph: () => ({ graph: 'heartbeat-fixture' }),
  createSubconsciousGraph: () => ({ graph: 'subconscious-fixture' }),
}));
vi.mock('@pkg/agent/nodes/ThreadStateStore', () => ({
  loadThreadState: async() => fixtures.savedState,
  saveThreadState: async() => undefined,
}));
vi.mock('@pkg/agent/files/containerClient', () => ({ filesContainerRequest: fixtures.filesRequest }));
vi.mock('@pkg/utils/logging', () => ({
  default: { background: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), log: vi.fn() } },
}));

import { GraphLocalPromptFileOverride } from '@pkg/agent/prompts/GraphLocalPromptFileOverride';
import { GraphRegistry } from '@pkg/agent/services/GraphRegistry';

const promptText = 'SYNTHETIC GRAPH-LOCAL CODING-MANAGER PROMPT — fixture only';
const authorizedSnapshot = () => ({
  collectionId: 'collection-fixture', fileId: 'file-fixture',
  path: 'Use Cases/agents/coding-manager/prompt.md',
  publishedVersionId: 'version-fixture', activeOccurrenceId: 'active-occurrence-fixture',
  receipt: {
    decisionId: 'decision-fixture', requestId: 'request-fixture', reviewedPublishedVersionId: null,
    reviewedOccurrenceId: 'reviewed-occurrence-fixture', activeOccurrenceId: 'active-occurrence-fixture',
  },
  contentBase64: Buffer.from(promptText, 'utf8').toString('base64'),
});

describe('GraphRegistry approved coding-manager prompt', () => {
  afterEach(() => {
    fixtures.savedState = undefined;
    fixtures.filesRequest.mockReset();
    GraphRegistry.clearAll();
  });

  // risk: prompt integrity — only a true no-cache/no-save fresh manager launch receives the authorized Files snapshot.
  it('acquires once on a fresh agent launch, then reuses the same graph with baseline prompt', async() => {
    fixtures.filesRequest.mockResolvedValue(new Response(JSON.stringify(authorizedSnapshot()), { status: 200 }));
    const overrides = new GraphLocalPromptFileOverride();

    const first = await GraphRegistry.getOrCreateAgentGraph('coding-manager', 'fresh-launch');

    expect(fixtures.filesRequest).toHaveBeenCalledWith('/v1/system/coding-manager-prompt/publication', {
      agent_id: 'coding-manager', thread_id: 'fresh-launch', job_id: undefined,
    }, expect.objectContaining({ method: 'GET', cache: 'no-store' }));
    expect(overrides.read(first.state, 'coding-manager')?.content).toBe(promptText);
    expect(JSON.stringify(first.state)).not.toContain(promptText);
    expect(Object.keys(first.state)).not.toContain(promptText);

    const reused = await GraphRegistry.getOrCreateAgentGraph('coding-manager', 'fresh-launch');
    expect(reused.graph).toBe(first.graph);
    expect(overrides.read(reused.state, 'coding-manager')).toBeUndefined();
    expect(fixtures.filesRequest).toHaveBeenCalledTimes(1);
  });

  it('restores saved thread state on the baseline without reading or attaching Files prompt bytes', async() => {
    // risk: state isolation — prompt bytes from a prior process must not survive save/restore.
    fixtures.savedState = {
      messages: [],
      metadata: { threadId: 'restored-thread', wsChannel: 'coding-manager', agentId: 'coding-manager' },
    };

    const restored = await GraphRegistry.getOrCreateAgentGraph('coding-manager', 'restored-thread');

    expect(fixtures.filesRequest).not.toHaveBeenCalled();
    expect(new GraphLocalPromptFileOverride().read(restored.state, 'coding-manager')).toBeUndefined();
  });

  it('rebuilds a saved state for a different identity on the baseline without a Files prompt read', async() => {
    // risk: identity isolation — switching an existing thread to coding-manager cannot inherit another agent's prompt.
    fixtures.savedState = {
      messages: [],
      metadata: { threadId: 'identity-rebuild', wsChannel: 'other-agent', agentId: 'other-agent' },
    };

    const rebuilt = await GraphRegistry.getOrCreateAgentGraph('coding-manager', 'identity-rebuild');

    expect(fixtures.filesRequest).not.toHaveBeenCalled();
    expect(new GraphLocalPromptFileOverride().read(rebuilt.state, 'coding-manager')).toBeUndefined();
  });
});

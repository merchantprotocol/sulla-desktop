// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
vi.mock('@pkg/agent/nodes/Graph', () => ({
  createAgentGraph: () => ({}),
  createHeartbeatGraph: () => ({}),
  createSubconsciousGraph: () => ({}),
}));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: async() => '' } }));
vi.mock('@pkg/utils/logging', () => ({
  default: { background: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), log: vi.fn() } },
}));

import { GraphRegistry } from '@pkg/agent/services/GraphRegistry';
import { WorkerTurnPromptBuilder } from '@pkg/agent/tools/agents/workerMessaging';

describe('Domain memory writer omitWorkerGuidance', () => {
  afterEach(() => {
    GraphRegistry.clearAll();
  });

  // Story: Domain memory writers opt out of delegated worker check-in/review guidance while other subconscious graphs do not
  // Asked: 2026-12-16 · Source: ACCEPTANCE-memory-writers-unblock.md (AC-5), PR #4054
  // Catches: createDomainMemoryWriter failing to stamp omitWorkerGuidance: true or another subconscious builder accidentally opting out
  it('stamps omitWorkerGuidance: true only on createDomainMemoryWriter and produces a bare turn prompt', async() => {
    const writer = await GraphRegistry.createDomainMemoryWriter({
      domain: 'world',
      threadId: 'memory-writer:world',
      systemPrompt: 'Maintain world memory.',
      userMessage: 'Process pending transcripts.',
      tools: [],
    });
    const writerMeta = writer.state.metadata as Record<string, unknown>;
    expect(writer.state.metadata.isSubAgent).toBe(true);
    expect(writerMeta.omitWorkerGuidance).toBe(true);

    const other = await GraphRegistry.createSubconscious({
      systemPrompt: 'Summarize.',
      tools: [],
      userMessage: 'Summarize the thread.',
      agentLabel: 'summarizer',
    });
    const otherMeta = other.state.metadata as Record<string, unknown>;
    expect(other.state.metadata.isSubAgent).toBe(true);
    expect(otherMeta.omitWorkerGuidance).toBe(false);

    const queue = {
      pendingMessagesForThread: async() => [],
      markMessagesDelivered: async() => undefined,
    };
    const builder = new WorkerTurnPromptBuilder(queue as any);
    const writerPrompt = await builder.build(writer.state, 'Process pending transcripts.');
    expect(writerPrompt.prompt).toBe('Process pending transcripts.');

    const otherPrompt = await builder.build(other.state, 'Summarize the thread.');
    expect(otherPrompt.prompt).toContain('[Worker check-ins]');
    expect(otherPrompt.prompt).toContain('Summarize the thread.');
  });
});

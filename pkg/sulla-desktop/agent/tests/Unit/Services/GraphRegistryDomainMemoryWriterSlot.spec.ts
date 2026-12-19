// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
vi.mock('@pkg/agent/nodes/Graph', () => ({
  createAgentGraph: () => ({}),
  createHeartbeatGraph: () => ({}),
  createSubconsciousGraph: () => ({}),
}));
vi.mock('@pkg/agent/nodes/ThreadStateStore', () => ({ loadThreadState: async() => undefined, saveThreadState: async() => undefined }));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: async() => '' } }));
vi.mock('@pkg/agent/services/AgentDefinitionService', () => ({ agentDefinitionService: { findBySlug: async() => null } }));
vi.mock('@pkg/agent/tools/manifests', () => ({}));
vi.mock('@pkg/agent/tools/registry', () => ({ toolRegistry: { convertToolToLLM: async(name: string) => ({ name }) } }));
vi.mock('@pkg/utils/logging', () => ({
  default: { background: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), log: vi.fn() } },
}));

import { ClaudeToolPolicy } from '@pkg/agent/languagemodels/claudeToolPolicy';
import { resolveModelSlot } from '@pkg/agent/languagemodels/modelSlotRouting';
import { GraphRegistry } from '@pkg/agent/services/GraphRegistry';

describe('GraphRegistry.createDomainMemoryWriter', () => {
  // Story: Domain memory writers run on the subconscious model slot with omitWorkerGuidance and strict MCP-only lockdown (no native Bash/file tools)
  // Asked: 2026-12-17 · Source: PR #4105 / 9dcc5f4e3 (Epic B: align domain memory writers with standard subconscious agents, Jonathon; supersedes PR #4057 Bash exception)
  // Catches: writers drifting back to the primary slot, dropping omitWorkerGuidance or mcpOnlyTools, or regaining native Bash/Read/Write/Edit tools
  it('builds writer state on the subconscious slot with MCP-only lockdown and worker guidance omitted', async() => {
    const { state } = await GraphRegistry.createDomainMemoryWriter({
      domain: 'world', threadId: 'memory-writer:world', systemPrompt: 'sys', userMessage: 'go', tools: ['memory_x'],
    });
    const metadata = state.metadata as Record<string, unknown>;
    expect(metadata.modelSlot).toBe('subconscious');
    expect(resolveModelSlot(metadata)).toBe('subconscious');
    expect(metadata.mcpOnlyTools).toBe(true);
    expect(metadata.omitWorkerGuidance).toBe(true);
    const denied = new ClaudeToolPolicy().disallowedToolsFor(metadata).split(' ');
    for (const tool of ['Bash', 'Read', 'Write', 'Edit']) expect(denied).toContain(tool);
  });
});

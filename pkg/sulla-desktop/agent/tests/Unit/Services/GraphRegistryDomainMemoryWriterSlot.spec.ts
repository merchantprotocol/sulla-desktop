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
  // Story: The domain memory writers run on the subconscious model slot, not the primary one, and keep Bash for `sulla memory/<tool>`
  // Asked: 2026-12-16 · Source: Product Owner chat, PR #4057 (Jonathon's rule: writers on the subconscious slot)
  // Catches: writers drifting back to the primary slot (expensive model) or losing the flag that keeps their native tools
  it('builds writer state on the subconscious slot with native tools still allowed', async() => {
    const { state } = await GraphRegistry.createDomainMemoryWriter({
      domain: 'world', threadId: 'memory-writer:world', systemPrompt: 'sys', userMessage: 'go', tools: ['memory_x'],
    });
    expect(state.metadata.modelSlot).toBe('subconscious');
    expect(resolveModelSlot(state.metadata as any)).toBe('subconscious');
    expect((state.metadata as any).domainMemoryWriter).toBe(true);
    expect(new ClaudeToolPolicy().disallowedToolsFor(state.metadata as any).split(' ')).not.toContain('Bash');
  });
});

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { loadAgentPromptData } from '../../../nodes/BaseNode';
import { GraphLocalPromptFileOverride } from '../../../prompts/GraphLocalPromptFileOverride';

describe('BaseNode graph-local prompt.md assembly', () => {
  // risk: prompt integrity — the authorized prompt replaces prompt.md only and never mutates the shared agent definition.
  it('uses immutable prompt.md bytes while preserving every other file and definition value', async() => {
    const state = { metadata: { agent: { prompt: 'SYNTHETIC BASELINE CONFIG PROMPT' } } };
    const overrides = new GraphLocalPromptFileOverride();
    const definition = {
      enabled: true,
      status: 'active',
      name: 'Coding Manager',
      description: 'fixture',
      config: { tools: ['exec'] },
      allowed_tools: ['exec'],
      skill_refs: [],
      prompt_content: 'SYNTHETIC LEGACY FALLBACK PROMPT',
      prompt_files: {
        'prompt.md': 'SYNTHETIC OLD PROMPT-MD',
        'soul.md': 'SYNTHETIC UNCHANGED SOUL FILE',
        'work.md': 'SYNTHETIC UNCHANGED WORK FILE',
      },
    };
    overrides.attach(state, {
      agentId: 'coding-manager', fileName: 'prompt.md', content: 'SYNTHETIC APPROVED PROMPT-MD',
      fileId: 'file-fixture', versionId: 'version-fixture', decisionId: 'decision-fixture',
      requestId: 'request-fixture', activeOccurrenceId: 'occurrence-fixture',
    });

    const result = await loadAgentPromptData(
      'coding-manager',
      Promise.resolve({}),
      Promise.resolve(definition),
      overrides.read(state, 'coding-manager'),
    );

    expect(result?.genericPrompt).toContain('SYNTHETIC APPROVED PROMPT-MD');
    expect(result?.genericPrompt).not.toContain('SYNTHETIC OLD PROMPT-MD');
    expect(result?.genericPrompt).toContain('SYNTHETIC UNCHANGED SOUL FILE');
    expect(result?.genericPrompt).toContain('SYNTHETIC UNCHANGED WORK FILE');
    expect(result?.genericPrompt).not.toContain('SYNTHETIC LEGACY FALLBACK PROMPT');
    expect(state.metadata.agent.prompt).toBe('SYNTHETIC BASELINE CONFIG PROMPT');
    expect(definition.prompt_files['prompt.md']).toBe('SYNTHETIC OLD PROMPT-MD');
  });

  it('preserves legacy prompt_content when adding a missing prompt.md override', async() => {
    // risk: prompt integrity — a graph-local file overlay cannot erase unrelated legacy prompt content.
    const result = await loadAgentPromptData(
      'coding-manager',
      Promise.resolve({}),
      Promise.resolve({
        enabled: true, status: 'active', name: 'Coding Manager', description: 'fixture',
        config: {}, allowed_tools: [], skill_refs: [], prompt_content: 'SYNTHETIC LEGACY CONTENT', prompt_files: {},
      }),
      {
        agentId: 'coding-manager', fileName: 'prompt.md', content: 'SYNTHETIC NEW PROMPT-MD',
        fileId: 'file-fixture', versionId: 'version-fixture', decisionId: 'decision-fixture',
        requestId: 'request-fixture', activeOccurrenceId: 'occurrence-fixture',
      },
    );

    expect(result?.genericPrompt).toContain('SYNTHETIC LEGACY CONTENT');
    expect(result?.genericPrompt).toContain('SYNTHETIC NEW PROMPT-MD');
  });
});

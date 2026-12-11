// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { AgentModelCategoryPolicy } from '../../../languagemodels/AgentModelCategoryPolicy';
import { effectiveModelChoice } from '../../../languagemodels/threadModelChoice';

describe('AgentModelCategoryPolicy', () => {
  const policy = new AgentModelCategoryPolicy();

  it.each([
    ['coding-manager', 'claude-opus-5-5', 'frontier'],
    ['codex-sol-worker', 'gpt-5.6-sol', 'coding'],
    ['haiku-worker', 'claude-haiku-5-5', 'fast'],
    ['analyst', 'claude-sonnet-5-5', 'standard'],
  ])('migrates legacy model column for %s to a capability class', (slug, model, category) => {
    expect(policy.resolve({ slug, model })).toEqual({ mode: 'class', class: category });
  });

  it('retains an explicitly configured category without a provider', () => {
    expect(policy.resolve({ choice: { mode: 'class', class: 'local' } })).toEqual({ mode: 'class', class: 'local' });
  });

  it('preserves an explicit shared-list choice', () => {
    expect(policy.resolve({ choice: { mode: 'list' } })).toEqual({ mode: 'list' });
  });

  it.each([
    { mode: 'pin', provider: 'antigravity', model: 'neon' },
    { mode: 'pin', provider: 'antigravity', model: 'gemini-4-hydrogen', effort: 'high' },
    { mode: 'pin', provider: 'anthropic', model: 'claude-sonnet-4-5', effort: 'max' },
    { mode: 'pin', provider: 'ollama', model: 'qwen3:8b' },
    { mode: 'pin', provider: 'openrouter', model: 'openai/gpt-4.1', effort: 'medium' },
  ] as const)('preserves an explicit model pin with its optional effort: $provider/$model', choice => {
    expect(policy.resolve({ choice })).toEqual(choice);
  });

  it('trims provider and model on a valid pin and drops a blank effort', () => {
    expect(policy.resolve({ choice: { mode: 'pin', provider: ' antigravity ', model: ' neon ', effort: ' ' } }))
      .toEqual({ mode: 'pin', provider: 'antigravity', model: 'neon' });
  });

  it('migrates a missing, null, or invalid choice from legacy fields', () => {
    for (const choice of [undefined, null, { mode: 'broken' }, { mode: 'class', class: 'nope' }]) {
      expect(policy.resolve({ choice: choice as any, model: 'claude-haiku-5-5' })).toEqual({ mode: 'class', class: 'fast' });
    }
  });

  it('removes legacy provider and exact-model declarations from runtime config', () => {
    expect(policy.config({ provider: 'claude-code', model: 'claude-opus-5-5', modelSlot: 'primary', modelPriority: ['old'], tools: ['read'] }, { mode: 'class', class: 'frontier' }))
      .toEqual({ tools: ['read'], modelChoice: { mode: 'class', class: 'frontier' } });
  });

  it('leaves exact human chat selections above agent categories', () => {
    expect(effectiveModelChoice({
      provider: 'codex', model: 'gpt-6.1-sol',
      agentChoice: policy.resolve({ choice: { mode: 'pin', provider: 'claude-code', model: 'claude-opus-5-5' } }),
    })).toEqual({ mode: 'pin', provider: 'codex', model: 'gpt-6.1-sol' });
  });
});

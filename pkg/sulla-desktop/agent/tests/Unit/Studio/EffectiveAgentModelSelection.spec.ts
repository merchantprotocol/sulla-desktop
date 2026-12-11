// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { EffectiveAgentModelSelection } from '@pkg/components/studio/EffectiveAgentModelSelection';
import type { ModelRoutingState } from '@pkg/agent/languagemodels/modelRoutingTypes';

const state = {
  providers: [
    { id: 'antigravity', name: 'Google Antigravity', connected: true, local: false, subscription: true, status: 'ready', coolingUntil: null, lastError: null, models: [{ id: 'neon', label: 'Gemini 4 Neon' }] },
  ],
  workerBindings: { luna: { agentId: 'agent-1', revision: 1, editToken: 'token', candidates: [{ provider: 'antigravity', model: 'neon', effort: 'high' }] } },
} as unknown as ModelRoutingState;

describe('EffectiveAgentModelSelection', () => {
  it('prefers the matching worker binding and exposes provider/model/effort for filters and labels', () => {
    expect(new EffectiveAgentModelSelection(state).resolve({ id: 'agent-1', slug: 'luna', modelChoice: { mode: 'class', class: 'coding' } })).toMatchObject({
      choice: { mode: 'pin', provider: 'antigravity', model: 'neon', effort: 'high' },
      groupKey: 'provider:antigravity', groupLabel: 'Google Antigravity',
      displayLabel: 'Google Antigravity · Gemini 4 Neon · high',
      searchText: expect.stringContaining('neon'),
    });
  });

  it('uses a definition pin when no matching worker binding exists and ignores reused-slug bindings', () => {
    expect(new EffectiveAgentModelSelection(state).resolve({ id: 'replacement', slug: 'luna', modelChoice: { mode: 'pin', provider: 'antigravity', model: 'neon' } })).toMatchObject({
      groupKey: 'provider:antigravity', displayLabel: 'Google Antigravity · Gemini 4 Neon',
    });
  });

  it('uses the definition while a matching worker binding is still pending publication', () => {
    const pending = {
      ...state,
      workerBindings: { luna: { ...state.workerBindings.luna, pendingPublication: { fileId: 'file', versionId: 'version' } } },
    } as unknown as ModelRoutingState;
    expect(new EffectiveAgentModelSelection(pending).resolve({ id: 'agent-1', slug: 'luna', modelChoice: { mode: 'class', class: 'coding' } }))
      .toMatchObject({ choice: { mode: 'class', class: 'coding' }, groupKey: 'class:coding' });
  });

  it('groups explicit shared and class choices and includes their labels in search text', () => {
    expect(new EffectiveAgentModelSelection(state).resolve({ id: 'other', slug: 'other', modelChoice: { mode: 'list' } })).toMatchObject({ groupKey: 'shared', groupLabel: 'Shared defaults', displayLabel: 'Agents list' });
    const coding = new EffectiveAgentModelSelection(state).resolve({ id: 'other', slug: 'other', modelChoice: { mode: 'class', class: 'coding' } });
    expect(coding).toMatchObject({ groupKey: 'class:coding', groupLabel: 'Class: Coding', displayLabel: 'Class: Coding' });
    expect(coding.searchText.toLowerCase()).toContain('coding');
  });
});

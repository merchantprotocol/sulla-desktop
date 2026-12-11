// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { ModelRoutingStateRefresh } from '@pkg/components/settings/sections/ModelRoutingStateRefresh';
import type { ModelRoutingState } from '@pkg/agent/languagemodels/modelRoutingTypes';

function routing(patch: Partial<ModelRoutingState> = {}): ModelRoutingState {
  return {
    providers: [], agentsList: [], subconsciousList: [], classes: { frontier: [], standard: [], fast: [], coding: [], local: [] },
    followProviderOrder: { frontier: false, standard: false, fast: false, coding: false, local: false }, neverUse: [], ...patch,
  } as ModelRoutingState;
}

describe('ModelRoutingStateRefresh', () => {
  it('refreshes server-owned routing data without replacing pending edits or their rollback baseline', async() => {
    const previous = routing({ providers: [{ id: 'codex', connected: true } as any] });
    const fresh = routing({
      agentsList: [{ provider: 'grok', class: 'standard', enabled: true }],
      providers: [{ id: 'antigravity', connected: true } as any],
      workerBindings: { reviewer: { agentId: 'id', revision: 2, editToken: 'new', candidates: [] } },
      catalog: { checkedAt: 'server', added: [], removed: [], moved: [] },
    });
    let current = previous;
    const providersChanged = vi.fn();
    const refresh = new ModelRoutingStateRefresh({
      read: async() => fresh,
      current: () => current,
      replace: state => { current = state; },
      hasPendingWrites: () => true,
      pendingPatches: () => [{ agentsList: [{ provider: 'claude-code', class: 'coding', enabled: true }] }],
      providersChanged,
    });

    await refresh.refresh();

    expect(current.agentsList).toEqual([{ provider: 'claude-code', class: 'coding', enabled: true }]);
    expect(current.providers[0].id).toBe('antigravity');
    expect(current.workerBindings?.reviewer?.editToken).toBe('new');
    expect(current.catalog?.checkedAt).toBe('server');
    expect(refresh.rollback()?.agentsList).toEqual(fresh.agentsList);
    expect(providersChanged).toHaveBeenCalledOnce();
  });

  it('coalesces overlapping change notifications but rereads after the active request', async() => {
    let finishFirst!: (value: ModelRoutingState) => void;
    const firstRead = new Promise<ModelRoutingState>(resolve => { finishFirst = resolve; });
    const first = routing({ catalog: { checkedAt: 'first', added: [], removed: [], moved: [] } });
    const second = routing({ catalog: { checkedAt: 'second', added: [], removed: [], moved: [] } });
    let reads = 0;
    let current = routing();
    const refresh = new ModelRoutingStateRefresh({
      read: () => ++reads === 1 ? firstRead : Promise.resolve(second),
      current: () => current,
      replace: state => { current = state; },
      hasPendingWrites: () => false,
      pendingPatches: () => [],
    });

    const pending = refresh.refresh();
    const coalesced = refresh.refresh();
    expect(reads).toBe(1);
    finishFirst(first);
    await Promise.all([pending, coalesced]);

    expect(reads).toBe(2);
    expect(current.catalog?.checkedAt).toBe('second');
  });
});

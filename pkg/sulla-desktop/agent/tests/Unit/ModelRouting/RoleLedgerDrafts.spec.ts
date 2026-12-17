// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom
/// <reference path="../../../../typings/shims-vue.d.ts" />

import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';

import type { ModelRoutingState } from '@pkg/agent/languagemodels/modelRoutingTypes';
import RoleLedger from '@pkg/components/settings/sections/modelRouting/RoleLedger.vue';
import { LedgerDrafts } from '@pkg/components/settings/sections/modelRouting/ledgerDraft';

function state(): any {
  const codexModels = [{ id: 'gpt-6-sol', label: 'GPT-6 Sol', efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' }, { id: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: [{ id: 'low' }, { id: 'high' }] }];
  const none = { frontier: [], standard: [], fast: [], coding: [], subconscious: [], local: [] };
  return {
    agentsList:          [{ provider: 'codex', class: 'coding', enabled: true }],
    subconsciousList:    [],
    classes:             { ...none, coding: [{ provider: 'codex', model: 'gpt-6-luna', chosen: true }] },
    followProviderOrder: { frontier: true, standard: true, fast: true, coding: false, subconscious: false, local: true },
    neverUse:            [],
    providers:           [{ id: 'codex', name: 'codex', connected: true, local: false, subscription: true, status: 'ready', coolingUntil: null, lastError: null, models: codexModels }],
    recommended:         { agentsList: [], subconsciousList: [], classes: none, followProviderOrder: {}, neverUse: [] },
    catalog:             { checkedAt: null, added: [], removed: [], moved: [] },
    classUsers:          {},
  };
}
const mountLedger = (s = state()) => mount(RoleLedger, { props: { state: s, now: Date.now() }, attachTo: document.body });
const bar = () => document.body.querySelector('.ld-bar');

afterEach(() => { document.body.innerHTML = ''; LedgerDrafts.shared.clear(); vi.unstubAllGlobals() });

describe('unsaved model choices are visible and survive leaving the page', () => {
  // risk: a change made without a visible Save is silently lost
  it('adds the connected Antigravity CLI default to each cloud role', async() => {
    const s = state();
    s.providers.push({
      id: 'antigravity', name: 'Google Antigravity', connected: true, local: false, accessMethod: 'subscription-cli', accessLabel: 'Subscription · CLI',
      models: [{ id: 'antigravity', label: 'Auto (Antigravity default)' }],
    });
    const w = mountLedger(s);

    for (const role of ['Frontier', 'Standard', 'Fast', 'Coding', 'Subconscious']) {
      await w.get(`[aria-label="Add provider to ${ role }"]`).trigger('click');
      const add = w.findAll('button').find(button => button.text() === 'Add Google Antigravity')!;
      await add.trigger('click');
      expect(w.get(`[aria-label^="Google Antigravity model for ${ role }:"]`).text()).toBe('Auto (Antigravity default)');
    }
    expect(w.findAll('.ld-line').filter(line => line.text().includes('Subscription · CLI'))).toHaveLength(5);
    w.unmount();
  });

  it('drags a provider to first place in one role and saves only that role’s order', async() => {
    const s = state();
    s.providers.push({ id: 'antigravity', name: 'Google Antigravity', connected: true, models: [{ id: 'antigravity', label: 'Auto (Antigravity default)' }] });
    s.agentsList.push({ provider: 'offline', class: 'fast', enabled: false });
    const entries = [{ provider: 'codex', model: 'gpt-6-luna' }, { provider: 'offline', model: 'saved-model' }, { provider: 'antigravity', model: 'antigravity' }];
    for (const role of ['frontier', 'standard', 'fast', 'coding', 'subconscious']) s.classes[role] = [...entries];
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const w = mountLedger(s);
    const rows = w.findAll('[aria-label="Fast provider order"] [data-key]');
    rows.forEach((row, index) => {
      const top = index * 50;
      vi.spyOn(row.element, 'getBoundingClientRect').mockReturnValue({ top, height: 50 } as DOMRect);
    });
    const grip = rows[1].get('button[title="Drag to reorder"]');
    Object.defineProperty(grip.element, 'setPointerCapture', { value: vi.fn() });

    await grip.trigger('pointerdown', { button: 0, pointerId: 1, clientY: 75 });
    await grip.trigger('pointermove', { pointerId: 1, clientY: 25 });
    await grip.trigger('pointerup', { pointerId: 1, clientY: 25 });
    await nextTick();

    const save = bar()?.querySelector<HTMLButtonElement>('.ld-btn-pri');
    expect(save).toBeTruthy();
    save!.click();
    await nextTick();
    const [patch] = w.emitted('save')![0] as [ModelRoutingState];
    expect(patch.classes.fast).toEqual([...entries].reverse());
    for (const role of ['frontier', 'standard', 'coding', 'subconscious'] as const) expect(patch.classes[role]).toEqual(entries);
    expect(patch.followProviderOrder).toEqual({ ...s.followProviderOrder, fast: false });
    w.unmount();
  });

  it('shows the save bar as soon as a model or effort changes', async() => {
    const w = mountLedger();
    expect(bar()).toBeNull();
    await w.find('.ld-seg button[aria-checked="false"]').trigger('click');
    expect(bar()?.textContent).toContain('1 unsaved change');
    w.unmount();
  });

  // risk: switching to another settings page dropped the edit (the bug the user hit)
  it('keeps an unsaved edit when the page is left and opened again', async() => {
    const s = state();
    const first = mountLedger(s);
    await first.find('.ld-seg button[aria-checked="false"]').trigger('click');
    first.unmount();

    const again = mountLedger(s);
    await nextTick();
    expect(bar()?.textContent).toContain('unsaved');
    again.unmount();
  });

  it('shows refreshed saved routing without creating an unsaved draft', async() => {
    const w = mountLedger();
    const refreshed = state();
    refreshed.classes.coding[0].model = 'gpt-6-sol';

    await w.setProps({ state: refreshed });

    expect(w.find('.ld-model').text()).toBe('GPT-6 Sol');
    expect(bar()).toBeNull();
    expect(w.emitted('save')).toBeUndefined();

    await w.find('.ld-seg button[aria-checked="false"]').trigger('click');
    expect(bar()?.textContent).toContain('1 unsaved change');
    expect(refreshed.classes.coding[0].effort).toBeUndefined();
    w.unmount();
  });

  it('preserves an edited role while adopting refreshed settings for untouched roles', async() => {
    const initial = state();
    initial.classes.frontier = [{ provider: 'codex', model: 'gpt-6-luna', chosen: true }];
    const w = mountLedger(initial);
    await w.find('[aria-label$="effort for Coding"] button[aria-checked="false"]').trigger('click');

    const refreshed = state();
    refreshed.classes.frontier = [{ provider: 'codex', model: 'gpt-6-sol', chosen: true }];
    await w.setProps({ state: refreshed });

    expect(w.find('[aria-label*="model for Frontier"]').text()).toBe('GPT-6 Sol');
    expect(bar()?.textContent).toContain('1 unsaved change');
    expect(bar()?.textContent).toContain('Coding');
    expect(w.emitted('save')).toBeUndefined();
    w.unmount();
  });

  it('drops the kept edit once the saved settings changed underneath it', async() => {
    const first = mountLedger();
    await first.find('.ld-seg button[aria-checked="false"]').trigger('click');
    first.unmount();

    const changed = state(); changed.classes.coding[0].model = 'gpt-6-sol';
    const again = mountLedger(changed);
    await nextTick();
    expect(bar()).toBeNull();
    again.unmount();
  });
});

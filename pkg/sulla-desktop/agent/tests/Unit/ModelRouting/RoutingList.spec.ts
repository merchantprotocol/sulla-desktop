// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import RoutingList from '@pkg/components/settings/sections/modelRouting/RoutingList.vue';
vi.mock('@pkg/composables/preferences/openInMain', () => ({ openMainTab: vi.fn() }));

const state: any = {
  agentsList: [], subconsciousList: [],
  classes: { frontier: [], standard: [{ provider: 'antigravity', model: 'gemini-4-neon' }], fast: [], coding: [], local: [] },
  followProviderOrder: { frontier: false, standard: false, fast: false, coding: false, local: false },
  neverUse: [],
  providers: [{ id: 'antigravity', name: 'Google Antigravity', connected: true, local: false, subscription: true, accessMethod: 'subscription-cli', accessLabel: 'Subscription · CLI', status: 'ready', coolingUntil: null, lastError: null,
    models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }] }],
  recommended: { agentsList: [], subconsciousList: [], classes: { frontier: [], standard: [], fast: [], coding: [], local: [] }, followProviderOrder: {}, neverUse: [] },
};
const mounted: ReturnType<typeof mount>[] = [];
afterEach(() => { mounted.splice(0).forEach(wrapper => wrapper.unmount()); document.body.innerHTML = ''; });

describe('RoutingList provider picker', () => {
  it('lets Subconscious use a provider that the runtime can route', async() => {
    const wrapper = mount(RoutingList, { attachTo: document.body, props: {
      listKey: 'subconscious', title: 'Subconscious agents', subtitle: 'Models for memory and background tasks.', resetLabel: 'Reset', footHint: '',
      state, rows: [], now: Date.now(),
    } }); mounted.push(wrapper);
    await wrapper.get('button[aria-haspopup="dialog"]').trigger('click');
    const group = wrapper.find('[role="group"][aria-label="Google Antigravity"]');
    expect(group.exists()).toBe(true);
    await group.findAll('button.mr-pi').find(button => button.text().includes('Standard'))!.trigger('click');
    expect(wrapper.emitted('update')?.at(-1)?.[0]).toEqual([{ provider: 'antigravity', class: 'standard', enabled: true }]);
  });
});

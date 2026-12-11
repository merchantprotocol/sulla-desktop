// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ invoke: vi.fn(), writes: [] as string[] }));

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: f.invoke,
    on: vi.fn(),
    removeListener: vi.fn(),
  },
}));
vi.mock('@pkg/composables/preferences/useSullaSetting', () => ({
  useSullaSetting: (_key: string, initial: unknown) => ({
    value: { value: initial }, error: { value: '' }, reload: vi.fn(), save: vi.fn(),
  }),
}));
vi.mock('@pkg/components/settings/sections/modelRouting/DefaultsCard.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@pkg/components/settings/sections/modelRouting/RoleLedger.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@pkg/components/settings/sections/modelRouting/RouteTrace.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@pkg/components/settings/sections/modelRouting/RoutingIcon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@pkg/components/settings/sections/modelRouting/RoutingList.vue', () => ({
  default: {
    props: ['listKey'],
    emits: ['update', 'reset', 'toast'],
    template: '<div><button v-if="listKey === \'agents\'" data-action="edit-agents" @click="$emit(\'update\', [{ provider: \'codex\', class: \'coding\', enabled: true }])">Edit</button><button v-if="listKey === \'agents\'" data-action="reset-agents" @click="$emit(\'reset\')">Reset</button></div>',
  },
}));
vi.mock('@pkg/components/settings/PrefMore.vue', () => ({ default: { template: '<div><slot /></div>' } }));
vi.mock('@pkg/components/settings/PrefRow.vue', () => ({ default: { template: '<div><slot /></div>' } }));

import ModelsSection from '@pkg/components/settings/sections/ModelsSection.vue';
import { MODEL_ROUTING_IPC } from '@pkg/agent/languagemodels/modelRoutingTypes';

const savedState = {
  providers: [], agentsList: [], subconsciousList: [],
  classes: { frontier: [], standard: [], fast: [], coding: [], local: [] },
  followProviderOrder: { frontier: false, standard: false, fast: false, coding: false, local: false },
  neverUse: [],
};
const resetState = { ...savedState, agentsList: [{ provider: 'codex', class: 'coding', enabled: true }] };
const mounted: ReturnType<typeof mount>[] = [];

beforeEach(() => {
  f.writes.length = 0;
  f.invoke.mockReset();
  f.invoke.mockImplementation(async(channel: string) => {
    f.writes.push(channel);
    if (channel === MODEL_ROUTING_IPC.get) return structuredClone(savedState);
    if (channel === MODEL_ROUTING_IPC.cliCheck) return [];
    if (channel === MODEL_ROUTING_IPC.reset) return structuredClone(resetState);
    return structuredClone(savedState);
  });
  vi.useFakeTimers();
});

afterEach(() => {
  mounted.splice(0).forEach(wrapper => wrapper.unmount());
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('AI Models reset ordering', () => {
  it('commits a pending list edit before the user-requested reset', async() => {
    const wrapper = mount(ModelsSection, { attachTo: document.body });
    mounted.push(wrapper);
    await flushPromises();

    await wrapper.get('[data-action="edit-agents"]').trigger('click');
    await wrapper.get('[data-action="reset-agents"]').trigger('click');
    await flushPromises();
    await vi.advanceTimersByTimeAsync(300);

    expect(f.writes.filter(channel => channel === MODEL_ROUTING_IPC.set || channel === MODEL_ROUTING_IPC.reset))
      .toEqual([MODEL_ROUTING_IPC.set, MODEL_ROUTING_IPC.reset]);
  });
});

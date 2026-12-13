// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  invoke: vi.fn(),
  writes: [] as string[],
  listeners: new Map<string, Array<(...args: any[]) => void>>(),
  serverState: null as any,
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: f.invoke,
    on: vi.fn((channel: string, listener: (...args: any[]) => void) => {
      f.listeners.set(channel, [...(f.listeners.get(channel) ?? []), listener]);
    }),
    removeListener: vi.fn((channel: string, listener: (...args: any[]) => void) => {
      f.listeners.set(channel, (f.listeners.get(channel) ?? []).filter(existing => existing !== listener));
    }),
  },
}));
vi.mock('@pkg/composables/preferences/useSullaSetting', () => ({
  useSullaSetting: (_key: string, initial: unknown) => ({
    value: { value: initial }, error: { value: '' }, reload: vi.fn(), save: vi.fn(),
  }),
}));
vi.mock('@pkg/components/settings/sections/modelRouting/DefaultsCard.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@pkg/components/settings/sections/modelRouting/RoleLedger.vue', () => ({ default: {
  props: ['state'],
  template: '<div data-testid="routing-state"><span data-testid="providers">{{ state.providers.map(p => p.id + ":" + p.connected).join("|") }}</span><span data-testid="catalog">{{ state.catalog?.checkedAt || "" }}</span><span data-testid="bindings">{{ Object.keys(state.workerBindings || {}).join(",") }}</span><span data-testid="inheritance">{{ Object.keys(state.workerInheritance || {}).join(",") }}</span></div>',
} }));
vi.mock('@pkg/components/settings/sections/modelRouting/RouteTrace.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@pkg/components/settings/sections/modelRouting/RoutingIcon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@pkg/components/settings/sections/modelRouting/RoutingList.vue', () => ({
  default: {
    props: ['listKey', 'rows'],
    emits: ['update', 'reset', 'toast'],
    template: '<div><span v-if="listKey === \'agents\'" data-testid="agents-rows">{{ JSON.stringify(rows) }}</span><button v-if="listKey === \'agents\'" data-action="edit-agents" @click="$emit(\'update\', [{ provider: \'codex\', class: \'coding\', enabled: true }])">Edit</button><button v-if="listKey === \'agents\'" data-action="reset-agents" @click="$emit(\'reset\')">Reset</button></div>',
  },
}));
vi.mock('@pkg/components/settings/PrefMore.vue', () => ({ default: { template: '<div><slot /></div>' } }));
vi.mock('@pkg/components/settings/PrefRow.vue', () => ({ default: { template: '<div><slot /></div>' } }));

import ModelsSection from '@pkg/components/settings/sections/ModelsSection.vue';
import { MODEL_ROUTING_IPC } from '@pkg/agent/languagemodels/modelRoutingTypes';

const savedState = {
  providers: [], agentsList: [], subconsciousList: [],
  classes: { frontier: [], standard: [], fast: [], coding: [], subconscious: [], local: [] },
  followProviderOrder: { frontier: false, standard: false, fast: false, coding: false, subconscious: false, local: false },
  neverUse: [],
};
const resetState = { ...savedState, agentsList: [{ provider: 'codex', class: 'coding', enabled: true }] };
const mounted: ReturnType<typeof mount>[] = [];

beforeEach(() => {
  f.writes.length = 0;
  f.listeners.clear();
  f.serverState = structuredClone(savedState);
  f.invoke.mockReset();
  f.invoke.mockImplementation(async(channel: string, ...args: any[]) => {
    f.writes.push(channel);
    if (channel === MODEL_ROUTING_IPC.get) return structuredClone(f.serverState);
    if (channel === MODEL_ROUTING_IPC.cliCheck) return [];
    if (channel === MODEL_ROUTING_IPC.reset) { f.serverState = structuredClone(resetState); return structuredClone(f.serverState) }
    if (channel === MODEL_ROUTING_IPC.set) { f.serverState = { ...f.serverState, ...structuredClone(args[0]) }; return structuredClone(f.serverState) }
    return structuredClone(f.serverState);
  });
  vi.useFakeTimers();
});

afterEach(() => {
  mounted.splice(0).forEach(wrapper => wrapper.unmount());
  vi.useRealTimers();
  document.body.innerHTML = '';
  delete (document as Document & { hidden?: boolean }).hidden;
});

function emitChanged() { for (const listener of f.listeners.get(MODEL_ROUTING_IPC.changed) ?? []) listener({}, undefined) }
function readCount(channel: string) { return f.writes.filter(write => write === channel).length }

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

describe('AI Models routing changes', () => {
  it('reloads changed routing state without replacing a pending unsaved list edit', async() => {
    const wrapper = mount(ModelsSection, { attachTo: document.body }); mounted.push(wrapper);
    await flushPromises();
    await wrapper.get('[data-action="edit-agents"]').trigger('click');
    expect(wrapper.get('[data-testid="agents-rows"]').text()).toContain('codex');
    f.serverState = {
      ...structuredClone(savedState),
      agentsList: [{ provider: 'grok', class: 'standard', enabled: true }],
      providers: [{ id: 'antigravity', name: 'Google Antigravity', connected: true, models: [] }],
      catalog: { checkedAt: 'changed' },
      workerBindings: { reviewer: { agentId: 'agent-1', revision: 2, editToken: 'new', candidates: [{ provider: 'antigravity', model: 'gemini-4-neon' }] } },
      workerInheritance: { reviewer: { agentId: 'agent-1', revision: 3, editToken: 'inheritance' } },
    };
    const reads = readCount(MODEL_ROUTING_IPC.get);
    emitChanged(); await flushPromises();
    expect(readCount(MODEL_ROUTING_IPC.get)).toBe(reads + 1);
    expect(wrapper.get('[data-testid="agents-rows"]').text()).toContain('codex');
    expect(wrapper.get('[data-testid="providers"]').text()).toContain('antigravity:true');
    expect(wrapper.get('[data-testid="catalog"]').text()).toBe('changed');
    expect(wrapper.get('[data-testid="bindings"]').text()).toBe('reviewer');
    expect(wrapper.get('[data-testid="inheritance"]').text()).toBe('reviewer');
    expect(readCount(MODEL_ROUTING_IPC.set)).toBe(0);
  });

});

// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, expect, it, vi } from 'vitest';
import DefaultsCard from '@pkg/components/settings/sections/modelRouting/DefaultsCard.vue';
import { MODEL_DEFAULTS_IPC, type ModelDefaultsState } from '@pkg/agent/languagemodels/modelDefaultsTypes';

const f = vi.hoisted(() => ({ invoke: vi.fn(), saved: null as any }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: f.invoke } }));

const provider = (id: string, connected = true, status = 'ready') => ({
  id, name: `Fixture ${id.toUpperCase()}`, connected, accessMethod: 'subscription-cli', accessLabel: 'Fixture connection',
  local: false, subscription: true, status, coolingUntil: null, lastError: null,
  models: [{ id: `${id}-model`, label: `${id.toUpperCase()} Model` }],
});
const modelState: any = {
  workers: [], agentsList: [], subconsciousList: [], classes: { frontier: [], standard: [], fast: [], coding: [], subconscious: [], local: [] },
  followProviderOrder: {}, neverUse: [], providers: [provider('fixture-a'), provider('fixture-b')],
};
function defaults(): ModelDefaultsState {
  const chat = { kind: 'agent' as const, agentId: 'sulla' };
  const heartbeat = { kind: 'agent' as const, agentId: 'heartbeat' };
  return {
    defaults: { chat: structuredClone(chat), heartbeat: structuredClone(heartbeat) },
    recommended: { chat: structuredClone(chat), heartbeat: structuredClone(heartbeat) },
    agents: [
      { slug: 'sulla', name: 'Sulla', whenToCall: '', modelChoice: { mode: 'list' }, hasModelChoice: false },
      { slug: 'heartbeat', name: 'Heartbeat', whenToCall: '', modelChoice: { mode: 'list' }, hasModelChoice: false },
      { slug: 'worker-x', name: 'Worker X', whenToCall: 'Fixture work', modelChoice: { mode: 'list' }, hasModelChoice: false },
    ],
  };
}
function setupIpc() {
  f.invoke.mockImplementation(async(channel: string, patch?: any) => {
    if (channel === MODEL_DEFAULTS_IPC.get) return structuredClone(f.saved);
    if (channel === MODEL_DEFAULTS_IPC.set) {
      f.saved = { ...f.saved, defaults: { ...f.saved.defaults, ...structuredClone(patch) } };
      return structuredClone(f.saved);
    }
    return structuredClone(f.saved);
  });
}
beforeEach(() => { f.saved = defaults(); f.invoke.mockReset(); setupIpc(); });

// Story: Heartbeat uses the same two-step Agent/Model picker shape as New chat, and switching type clears the previous pick.
// Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A9
// Catches: retaining an agent id after Model is chosen or saving the removed Heartbeat-only shape.
it('round-trips Heartbeat agent/model choices in the chat-default union shape', async() => {
  const wrapper = mount(DefaultsCard, { props: { state: modelState, now: Date.now() } });
  await flushPromises();
  const group = wrapper.get('[aria-label="Heartbeat: answer with"]');
  await group.get('[data-kind="model"]').trigger('click');
  await flushPromises();
  expect(f.invoke).toHaveBeenLastCalledWith(MODEL_DEFAULTS_IPC.set, { heartbeat: { kind: 'model', choice: { mode: 'list' } } });
  await wrapper.get('[aria-label="Heartbeat model"]').setValue('pin');
  await flushPromises();
  expect(f.invoke).toHaveBeenLastCalledWith(MODEL_DEFAULTS_IPC.set, { heartbeat: { kind: 'model', choice: { mode: 'pin', provider: 'fixture-a', model: 'fixture-a-model' } } });
  await group.get('[data-kind="agent"]').trigger('click');
  await flushPromises();
  expect(f.invoke).toHaveBeenLastCalledWith(MODEL_DEFAULTS_IPC.set, { heartbeat: { kind: 'agent', agentId: 'heartbeat' } });
});

// Story: Every connected provider is selectable for Heartbeat without a provider-specific exclusion.
// Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A8b/A9
// Catches: hiding an otherwise connected provider from the Heartbeat pin picker.
it('offers every connected fixture provider as an exact Heartbeat pin', async() => {
  f.saved.defaults.heartbeat = { kind: 'model', choice: { mode: 'list' } };
  const wrapper = mount(DefaultsCard, { props: { state: modelState, now: Date.now() } });
  await flushPromises();
  await wrapper.get('[aria-label="Heartbeat model"]').setValue('pin');
  await flushPromises();
  const values = wrapper.get('[data-def="heartbeat"]').find('[aria-label="Pinned provider"]').findAll('option').map(option => option.attributes('value'));
  expect(values).toEqual(['fixture-a', 'fixture-b']);
});

// Story: Settings shows one quiet last-skipped status only for the latest unresolved skipped wake, with no toast or modal.
// Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A10
// Catches: turning an unavailable exact pick into a disruptive notification or hiding its quiet audit status.
it('renders the latest skipped wake inline without emitting a notification', async() => {
  f.saved.heartbeatLastSkip = { at: '2026-12-23T20:00:00.000Z', reason: 'picked_model_unavailable:fixture-b', providerId: 'fixture-b' };
  const wrapper = mount(DefaultsCard, { props: { state: { ...modelState, providers: [provider('fixture-a'), provider('fixture-b', false, 'disconnected')] }, now: Date.now() } });
  await flushPromises();
  expect(wrapper.text()).toContain('Last wake skipped: Fixture FIXTURE-B signed out.');
  expect(wrapper.emitted('toast')).toBeUndefined();
  expect(wrapper.emitted('error')).toBeUndefined();
});

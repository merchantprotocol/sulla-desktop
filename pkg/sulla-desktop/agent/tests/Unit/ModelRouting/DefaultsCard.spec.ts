// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, expect, it, vi } from 'vitest';

import DefaultsCard from '@pkg/components/settings/sections/modelRouting/DefaultsCard.vue';
import { MODEL_DEFAULTS_IPC, type ModelDefaultsState } from '@pkg/agent/languagemodels/modelDefaultsTypes';

const f = vi.hoisted(() => ({ invoke: vi.fn(), saved: null as any }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: f.invoke } }));

const modelState: any = {
  workers: [], agentsList: [], subconsciousList: [], classes: { frontier: [], standard: [], fast: [], coding: [], local: [] },
  followProviderOrder: {}, neverUse: [], providers: [{
    id: 'antigravity', name: 'Google Antigravity', connected: true, accessMethod: 'subscription-cli', accessLabel: 'Subscription · CLI',
    local: false, subscription: true, status: 'ready', coolingUntil: null, lastError: null,
    models: [{ id: 'antigravity', label: 'Auto (Antigravity default)' }],
  }],
};

function defaults(): ModelDefaultsState {
  const shared = { kind: 'model' as const, choice: { mode: 'list' as const } };
  return {
    defaults: { chat: structuredClone(shared), heartbeat: structuredClone(shared) },
    recommended: { chat: structuredClone(shared), heartbeat: structuredClone(shared) },
    agents: [{ slug: 'sulla', name: 'Sulla', whenToCall: '', modelChoice: { mode: 'list' } }],
  };
}

afterEach(() => { vi.clearAllMocks() });

it('allows a connected Google Antigravity subscription model as a shared default pin', async() => {
  f.saved = defaults();
  f.invoke.mockImplementation(async(channel: string, patch?: any) => {
    if (channel === MODEL_DEFAULTS_IPC.get) return structuredClone(f.saved);
    if (channel === MODEL_DEFAULTS_IPC.set) {
      f.saved = { ...f.saved, defaults: { ...f.saved.defaults, ...structuredClone(patch) } };
      return structuredClone(f.saved);
    }
    return structuredClone(f.saved);
  });
  const wrapper = mount(DefaultsCard, { props: { state: modelState, now: Date.now() } });
  await flushPromises();

  const choice = wrapper.get('[aria-label="New chats model"]');
  expect(choice.find('option[value="pin"]').element.disabled).toBe(false);
  await choice.setValue('pin'); await flushPromises();

  expect(f.invoke).toHaveBeenCalledWith(MODEL_DEFAULTS_IPC.set, {
    chat: { kind: 'model', choice: { mode: 'pin', provider: 'antigravity', model: 'antigravity' } },
  });
  expect(wrapper.get('[aria-label="Pinned provider"]').find('option[value="antigravity"]').exists()).toBe(true);
  wrapper.unmount();
});

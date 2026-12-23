// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import DefaultsCard from '@pkg/components/settings/sections/modelRouting/DefaultsCard.vue';
import { MODEL_DEFAULTS_IPC, type ModelDefaultsState } from '@pkg/agent/languagemodels/modelDefaultsTypes';

const f = vi.hoisted(() => ({ invoke: vi.fn(), saved: null as any, settings: new Map<string, any>() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: f.invoke } }));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: {
    get: vi.fn(async(key: string, fallback: any) => structuredClone(f.settings.get(key) ?? fallback)),
    set: vi.fn(async(key: string, value: any) => { f.settings.set(key, structuredClone(value)); }),
  },
}));
vi.mock('@pkg/agent/services/AgentDefinitionService', () => ({ agentDefinitionService: { list: vi.fn(async() => []) } }));
vi.mock('@pkg/agent/services/ChatAgentRouting', () => ({
  resolveRoutableAgent: vi.fn(async(id: string) => ({ id, slug: id, name: id, enabled: true, status: 'active' })),
  SULLA_ROUTE_AGENT_ID: 'sulla', DEFAULT_ROUTE_GRAPH_AGENT_ID: 'default-route',
}));
vi.mock('@pkg/agent/languagemodels/modelRouter', () => ({ isKnownProvider: (id: string) => id === 'antigravity' || id === 'codex' }));

import { setModelDefaults, validateModelDefault } from '@pkg/agent/languagemodels/modelDefaults';

const modelState: any = {
  workers: [], agentsList: [], subconsciousList: [], classes: { frontier: [], standard: [], fast: [], coding: [], subconscious: [], local: [] },
  followProviderOrder: {}, neverUse: [], providers: [{
    id: 'antigravity', name: 'Google Antigravity', connected: true, accessMethod: 'subscription-cli', accessLabel: 'Subscription · CLI',
    local: false, subscription: true, status: 'ready', coolingUntil: null, lastError: null,
    models: [{ id: 'antigravity', label: 'Auto (Antigravity default)' }],
  }],
};

function defaults(): ModelDefaultsState {
  const chat = { kind: 'model' as const, choice: { mode: 'list' as const } };
  const heartbeat = { agentId: 'heartbeat', modelChoice: { mode: 'list' as const } };
  return {
    defaults: { chat: structuredClone(chat), heartbeat: structuredClone(heartbeat) },
    recommended: { chat: structuredClone(chat), heartbeat: structuredClone(heartbeat) },
    agents: [{ slug: 'sulla', name: 'Sulla', whenToCall: '', modelChoice: { mode: 'list' }, hasModelChoice: true }],
  };
}

afterEach(() => { vi.clearAllMocks() });
beforeEach(() => { f.saved = null; f.settings.clear(); f.invoke.mockReset(); });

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

it('allows a connected Google Antigravity subscription model as a shared default pin', async() => {
  f.saved = defaults();
  setupIpc();
  const wrapper = mount(DefaultsCard, { props: { state: modelState, now: Date.now() } });
  await flushPromises();

  const choice = wrapper.get('[aria-label="New chats model"]');
  expect(choice.find<HTMLOptionElement>('option[value="pin"]').element.disabled).toBe(false);
  await choice.setValue('pin'); await flushPromises();

  expect(f.invoke).toHaveBeenCalledWith(MODEL_DEFAULTS_IPC.set, {
    chat: { kind: 'model', choice: { mode: 'pin', provider: 'antigravity', model: 'antigravity' } },
  });
  expect(wrapper.get('[aria-label="Pinned provider"]').find('option[value="antigravity"]').exists()).toBe(true);
  wrapper.unmount();
});

it('disables Heartbeat pinning when Google Antigravity is the only connected provider', async() => {
  f.saved = defaults();
  setupIpc();
  const wrapper = mount(DefaultsCard, { props: { state: modelState, now: Date.now() } });
  await flushPromises();

  expect(wrapper.get('[aria-label="New chats model"]').find<HTMLOptionElement>('option[value="pin"]').element.disabled).toBe(false);
  expect(wrapper.get('[aria-label="Heartbeat default model"]').find<HTMLOptionElement>('option[value="pin"]').element.disabled).toBe(true);
  wrapper.unmount();
});

it('omits Antigravity from Heartbeat pin options when another provider is available', async() => {
  f.saved = defaults();
  setupIpc();
  const codex = {
    id: 'codex', name: 'OpenAI Codex', connected: true, accessMethod: 'subscription-cli', accessLabel: 'Subscription · CLI',
    local: false, subscription: true, status: 'ready', coolingUntil: null, lastError: null,
    models: [{ id: 'gpt-6-luna', label: 'GPT-6 Luna' }],
  };
  const state = { ...structuredClone(modelState), providers: [...structuredClone(modelState.providers), codex] };
  const wrapper = mount(DefaultsCard, { props: { state, now: Date.now() } });
  await flushPromises();

  await wrapper.get('[aria-label="Heartbeat default model"]').setValue('pin');
  await flushPromises();

  const provider = wrapper.get('[aria-label="Pinned provider"]');
  expect(provider.find('option[value="codex"]').exists()).toBe(true);
  expect(provider.find('option[value="antigravity"]').exists()).toBe(false);
  expect(f.invoke).toHaveBeenCalledWith(MODEL_DEFAULTS_IPC.set, {
    heartbeat: { agentId: 'heartbeat', modelChoice: { mode: 'pin', provider: 'codex', model: 'gpt-6-luna' } },
  });
  wrapper.unmount();
});

it('labels an existing connected Antigravity Heartbeat pin as unavailable for Heartbeat', async() => {
  f.saved = defaults();
  f.saved.defaults.heartbeat = { agentId: 'heartbeat', modelChoice: { mode: 'pin', provider: 'antigravity', model: 'antigravity' } };
  setupIpc();
  const codex = {
    id: 'codex', name: 'OpenAI Codex', connected: true, accessMethod: 'subscription-cli', accessLabel: 'Subscription · CLI',
    local: false, subscription: true, status: 'ready', coolingUntil: null, lastError: null, models: [{ id: 'gpt-6-luna', label: 'GPT-6 Luna' }],
  };
  const state = { ...structuredClone(modelState), providers: [...structuredClone(modelState.providers), codex] };
  const wrapper = mount(DefaultsCard, { props: { state, now: Date.now() } });
  await flushPromises();

  expect(wrapper.get('[aria-label="Pinned provider"]').find('option[value="antigravity"]').text()).toContain('(not available for Heartbeat)');
  wrapper.unmount();
});

it('accepts Antigravity pins for chats and rejects them for Heartbeat before persisting', async() => {
  const pin = { kind: 'model' as const, choice: { mode: 'pin' as const, provider: 'antigravity', model: 'antigravity' } };

  await expect(validateModelDefault(pin, 'chat')).resolves.toEqual(pin);
  await expect(setModelDefaults({ chat: pin })).resolves.toMatchObject({ chat: pin });
  const saved = structuredClone(f.settings.get('modelDefaults'));

  const heartbeatPin = { agentId: 'heartbeat', modelChoice: pin.choice };
  await expect(validateModelDefault(heartbeatPin, 'heartbeat')).rejects.toThrow('Google Antigravity cannot be pinned as the Heartbeat default model');
  await expect(setModelDefaults({ heartbeat: heartbeatPin })).rejects.toThrow('Google Antigravity cannot be pinned as the Heartbeat default model');
  expect(f.settings.get('modelDefaults')).toEqual(saved);
});

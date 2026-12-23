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
vi.mock('@pkg/agent/languagemodels/modelRouter', () => ({ isKnownProvider: (id: string) => ['provider-alpha', 'provider-beta', 'provider-offline'].includes(id) }));

import { setModelDefaults, validateModelDefault } from '@pkg/agent/languagemodels/modelDefaults';

const modelState: any = {
  workers: [], agentsList: [], subconsciousList: [], classes: { frontier: [], standard: [], fast: [], coding: [], subconscious: [], local: [] },
  followProviderOrder: {}, neverUse: [], providers: [
    {
      id: 'provider-alpha', name: 'Provider Alpha', connected: true, accessMethod: 'subscription-cli', accessLabel: 'Subscription · CLI',
      local: false, subscription: true, status: 'ready', coolingUntil: null, lastError: null,
      models: [{ id: 'alpha-auto', label: 'Alpha Auto' }],
    },
    {
      id: 'provider-beta', name: 'Provider Beta', connected: true, accessMethod: 'api-key', accessLabel: 'API',
      local: false, subscription: false, status: 'ready', coolingUntil: null, lastError: null,
      models: [{ id: 'beta-fast', label: 'Beta Fast' }],
    },
    {
      id: 'provider-offline', name: 'Provider Offline', connected: false, accessMethod: 'unknown', accessLabel: 'Not connected',
      local: false, subscription: false, status: 'unavailable', coolingUntil: null, lastError: null,
      models: [{ id: 'offline-model', label: 'Offline Model' }],
    },
  ],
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

// Story: Jonathon can pin every connected provider for every role, including Heartbeat, while disconnected providers stay hidden
// Asked: 2026-12-23 · Source: PR #4497 brief
// Catches: Heartbeat filtering a connected provider or offering a provider that is not connected
it('offers every connected provider to chats and Heartbeat without provider-specific filtering', async() => {
  f.saved = defaults();
  setupIpc();
  const wrapper = mount(DefaultsCard, { props: { state: structuredClone(modelState), now: Date.now() } });
  await flushPromises();

  for (const label of ['New chats model', 'Heartbeat default model']) {
    const choice = wrapper.get(`[aria-label="${ label }"]`);
    expect(choice.find<HTMLOptionElement>('option[value="pin"]').element.disabled).toBe(false);
    await choice.setValue('pin');
    await flushPromises();

    const providers = wrapper.findAll('[aria-label="Pinned provider"]');
    const provider = providers[providers.length - 1];
    expect(provider.find('option[value="provider-alpha"]').exists()).toBe(true);
    expect(provider.find('option[value="provider-beta"]').exists()).toBe(true);
    expect(provider.find('option[value="provider-offline"]').exists()).toBe(false);
  }
  wrapper.unmount();
});

// Story: Jonathon can save a Heartbeat pin on any connected known provider
// Asked: 2026-12-23 · Source: PR #4497 brief
// Catches: validation or persistence rejecting a provider only because the target role is Heartbeat
it('validates and saves a Heartbeat pin for a connected known provider', async() => {
  const heartbeatPin = { agentId: 'heartbeat', modelChoice: { mode: 'pin' as const, provider: 'provider-beta', model: 'beta-fast' } };

  await expect(validateModelDefault(heartbeatPin, 'heartbeat')).resolves.toEqual(heartbeatPin);
  await expect(setModelDefaults({ heartbeat: heartbeatPin })).resolves.toMatchObject({ heartbeat: heartbeatPin });
  expect(f.settings.get('modelDefaults')).toMatchObject({ heartbeat: heartbeatPin });
});

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => {
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  return { getSettings: vi.fn(), setSettings: vi.fn(), listAgents: vi.fn(), editable: vi.fn(), providerInfo: vi.fn(), invoke: vi.fn(), listeners };
});
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: f.getSettings, set: f.setSettings } }));
vi.mock('@pkg/agent/services/AgentDefinitionService', () => ({ agentDefinitionService: { list: f.listAgents } }));
vi.mock('@pkg/agent/services/ChatAgentRouting', () => ({
  resolveRoutableAgent: vi.fn(async(id: string) => id === 'worker' ? { agentId: id } : null),
  SULLA_ROUTE_AGENT_ID: 'sulla', DEFAULT_ROUTE_GRAPH_AGENT_ID: 'sulla-workflow',
}));
vi.mock('@pkg/agent/languagemodels/modelRouter', () => ({
  isKnownProvider: (provider: string) => ['anthropic', 'antigravity', 'openrouter'].includes(provider),
  modelRouter: { getEditableState: f.editable, providerInfo: f.providerInfo },
}));
vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: f.invoke,
    on: (channel: string, listener: (...args: any[]) => void) => { const listeners = f.listeners.get(channel) ?? new Set(); listeners.add(listener); f.listeners.set(channel, listeners); },
    removeListener: (channel: string, listener: (...args: any[]) => void) => f.listeners.get(channel)?.delete(listener),
  },
}));

import DefaultsCard from '@pkg/components/settings/sections/modelRouting/DefaultsCard.vue';
import { MODEL_ROUTING_IPC, type ModelRoutingState } from '@pkg/agent/languagemodels/modelRoutingTypes';
import { enabledDefaultAgents, isModelDefaultChoice, setModelDefaults, validateModelDefault } from '@pkg/agent/languagemodels/modelDefaults';
import { sameModelChoice } from '@pkg/agent/languagemodels/modelDefaultsTypes';
import { defaultResolution } from '@pkg/components/settings/sections/modelRouting/routingLogic';

const pinned = { mode: 'pin' as const, provider: 'antigravity', model: 'gemini-4-neon', effort: 'high' };
const state = {
  providers: [{ id: 'antigravity', name: 'Google Antigravity', connected: true, accessMethod: 'subscription-cli', local: false, subscription: true, status: 'ready', coolingUntil: null, lastError: null,
    models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: [{ id: 'low' }, { id: 'high' }] }] }],
  agentsList: [], subconsciousList: [],
  classes: { frontier: [], standard: [], fast: [], coding: [], local: [] },
  followProviderOrder: { frontier: false, standard: false, fast: false, coding: false, local: false },
  neverUse: [], workerBindings: {},
} as unknown as ModelRoutingState;

function defaults(agents = [{ slug: 'sulla', name: 'Sulla', whenToCall: '', modelChoice: { mode: 'list' as const } }]) {
  return {
    defaults: { chat: { kind: 'model' as const, choice: { mode: 'pin' as const, provider: 'antigravity', model: 'gemini-4-neon' } }, heartbeat: { kind: 'agent' as const, agentId: 'sulla' } },
    recommended: { chat: { kind: 'agent' as const, agentId: 'sulla' }, heartbeat: { kind: 'agent' as const, agentId: 'sulla' } },
    agents,
  };
}

const mounted: ReturnType<typeof mount>[] = [];
beforeEach(() => {
  f.listeners.clear();
  f.getSettings.mockReset(); f.setSettings.mockReset(); f.listAgents.mockReset(); f.editable.mockReset(); f.providerInfo.mockReset(); f.invoke.mockReset();
  f.listAgents.mockResolvedValue([]);
  f.editable.mockResolvedValue({ workerBindings: {} });
  f.providerInfo.mockResolvedValue(state.providers);
  f.getSettings.mockResolvedValue(null);
  f.setSettings.mockResolvedValue(undefined);
});
afterEach(() => { mounted.splice(0).forEach(wrapper => wrapper.unmount()); document.body.innerHTML = ''; vi.restoreAllMocks(); });

describe('model defaults and effective agent selections', () => {
  it('uses an active matching worker binding as the agent default model choice', async() => {
    f.listAgents.mockResolvedValue([
      { id: 'worker-id', slug: 'worker', name: 'Worker', enabled: true, status: 'production', model_choice: { mode: 'class', class: 'coding' } },
      { id: 'replacement-id', slug: 'reused', name: 'Reused', enabled: true, status: 'production', model_choice: { mode: 'class', class: 'fast' } },
    ]);
    f.editable.mockResolvedValue({ workerBindings: {
      worker: { agentId: 'worker-id', candidates: [{ provider: 'anthropic', model: 'claude-sonnet-4-5', effort: 'high' }] },
      reused: { agentId: 'old-id', candidates: [{ provider: 'antigravity', model: 'old' }] },
    } });
    const agents = await enabledDefaultAgents();
    expect(agents.find(agent => agent.slug === 'worker')?.modelChoice).toEqual({ mode: 'pin', provider: 'anthropic', model: 'claude-sonnet-4-5', effort: 'high' });
    expect(agents.find(agent => agent.slug === 'reused')?.modelChoice).toEqual({ mode: 'class', class: 'fast' });
  });

  it('does not present a pending publication as the agent’s active default route', async() => {
    f.listAgents.mockResolvedValue([
      { id: 'worker-id', slug: 'worker', name: 'Worker', enabled: true, status: 'production', model_choice: { mode: 'class', class: 'coding' } },
    ]);
    f.editable.mockResolvedValue({ workerBindings: {
      worker: { agentId: 'worker-id', pendingPublication: { fileId: 'file', versionId: 'version' }, candidates: [{ provider: 'anthropic', model: 'claude-sonnet-4-5', effort: 'high' }] },
    } });
    const agents = await enabledDefaultAgents();
    expect(agents.find(agent => agent.slug === 'worker')?.modelChoice).toEqual({ mode: 'class', class: 'coding' });
  });

  it('preserves effort when validating a model default and includes it in choice identity', async() => {
    const input = { kind: 'model' as const, choice: pinned };
    expect(await validateModelDefault(input)).toEqual(input);
    expect(sameModelChoice(pinned, { ...pinned, effort: 'low' })).toBe(false);
    expect(sameModelChoice(pinned, { ...pinned })).toBe(true);
  });

  it('rejects malformed efforts and efforts not advertised for the selected catalog model', async() => {
    expect(isModelDefaultChoice({ kind: 'model', choice: { ...pinned, effort: ' high ' } })).toBe(false);
    await expect(validateModelDefault({ kind: 'model', choice: { ...pinned, effort: 'max' } }, 'chat'))
      .rejects.toThrow('not advertised');
  });

  it('preserves a well-formed effort when provider catalog discovery is unavailable', async() => {
    f.providerInfo.mockRejectedValue(new Error('catalog unavailable'));
    const input = { kind: 'model' as const, choice: pinned };
    expect(await validateModelDefault(input, 'chat')).toEqual(input);
  });

  it('does not allow Google Antigravity as a Heartbeat model default', async() => {
    const value = { kind: 'model' as const, choice: pinned };
    await expect(validateModelDefault(value, 'heartbeat')).rejects.toThrow('Google Antigravity cannot be pinned for Heartbeat.');
    expect(await validateModelDefault(value, 'chat')).toEqual(value);
  });

  it('passes the default key through the persisted model-default write path', async() => {
    f.getSettings.mockResolvedValue({
      chat: { kind: 'agent', agentId: 'sulla' }, heartbeat: { kind: 'agent', agentId: 'sulla' },
    });
    await expect(setModelDefaults({ heartbeat: { kind: 'model', choice: pinned } }))
      .rejects.toThrow('Google Antigravity cannot be pinned for Heartbeat.');
    expect(f.setSettings).not.toHaveBeenCalled();
  });

  it('shows the requested effort in the live resolution text', () => {
    expect(defaultResolution(state, 'Heartbeat', pinned, true, Date.now()).text).toContain('high effort');
  });
});

describe('DefaultsCard pinned model controls', () => {
  it('offers Antigravity and saves an advertised effort level or the provider default', async() => {
    let current = defaults();
    f.invoke.mockImplementation(async(name: string, patch?: any) => {
      if (name === 'model-defaults:get') return structuredClone(current);
      if (name === 'model-defaults:set') { current = { ...current, defaults: { ...current.defaults, ...patch } }; return structuredClone(current); }
      return undefined;
    });
    const wrapper = mount(DefaultsCard, { attachTo: document.body, props: { state, now: Date.now() } }); mounted.push(wrapper);
    await flushPromises();
    const provider = wrapper.get('[aria-label="Pinned provider"]');
    expect(provider.findAll('option').map(option => option.text())).toContain('Google Antigravity');
    const effort = wrapper.get('[aria-label="Reasoning effort"]');
    expect(effort.findAll('option').map(option => option.text())).toEqual(['Provider default', 'low', 'high']);
    await effort.setValue('high'); await flushPromises();
    expect(f.invoke).toHaveBeenCalledWith('model-defaults:set', { chat: { kind: 'model', choice: pinned } });
    await wrapper.get('[aria-label="Reasoning effort"]').setValue(''); await flushPromises();
    expect(f.invoke).toHaveBeenLastCalledWith('model-defaults:set', { chat: { kind: 'model', choice: { mode: 'pin', provider: 'antigravity', model: 'gemini-4-neon' } } });
  });

  it('refreshes agent model choices when worker routing changes', async() => {
    let current = defaults([{ slug: 'sulla', name: 'Sulla', whenToCall: '', modelChoice: { mode: 'list' } }, { slug: 'worker', name: 'Worker', whenToCall: '', modelChoice: { mode: 'class', class: 'coding' } }]);
    current.defaults.heartbeat = { kind: 'agent', agentId: 'worker' };
    f.invoke.mockImplementation(async(name: string) => name === 'model-defaults:get' ? structuredClone(current) : undefined);
    const wrapper = mount(DefaultsCard, { attachTo: document.body, props: { state, now: Date.now() } }); mounted.push(wrapper);
    await flushPromises();
    expect(wrapper.text()).toContain('Class: Coding');
    current = defaults([{ slug: 'sulla', name: 'Sulla', whenToCall: '', modelChoice: { mode: 'list' } }, { slug: 'worker', name: 'Worker', whenToCall: '', modelChoice: pinned }]);
    current.defaults.heartbeat = { kind: 'agent', agentId: 'worker' };
    for (const listener of f.listeners.get(MODEL_ROUTING_IPC.changed) ?? []) listener({}, undefined);
    await flushPromises();
    expect(wrapper.text()).toContain('Gemini 4 Neon');
    expect(wrapper.text()).toContain('high effort');
  });
});

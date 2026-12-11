// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';

const f = vi.hoisted(() => ({
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  providers: [] as any[],
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: f }));

import { AgentModelSelectorController } from '@pkg/pages/agent/AgentModelSelectorController';

describe('chat model selector access gate', () => {
  beforeEach(() => {
    f.invoke.mockReset();
    f.on.mockReset();
    f.removeListener.mockReset();
    f.providers = [
      { id: 'codex', name: 'OpenAI Codex', connected: true, accessMethod: 'subscription-cli', accessLabel: 'Subscription · CLI', selectable: true },
      { id: 'grok', name: 'Grok', connected: true, accessMethod: 'api-key', accessLabel: 'API · separate billing', selectable: true },
      { id: 'missing', name: 'Missing', accessMethod: 'subscription', accessLabel: 'Subscription · OAuth', selectable: true },
      { id: 'unknown', name: 'Unknown', connected: true, accessMethod: 'unknown', accessLabel: 'Connection unavailable', selectable: false, connectionStatus: 'unknown' },
      { id: 'disconnected', name: 'Disconnected', connected: false, accessMethod: 'api-key', accessLabel: 'API · separate billing', selectable: false },
    ];
    f.invoke.mockImplementation(async(channel: string, provider?: string) => {
      if (channel === 'model-provider:get-state') return { primaryProvider: '', activeModelId: '' };
      if (channel === 'agent-definitions:list') return [];
      if (channel === 'model-provider:get-providers') {
        return f.providers;
      }
      if (channel === 'model-provider:get-models') {
        return provider === 'codex'
          ? [{ id: 'codex', name: 'Auto (CLI default)', selectionMode: 'automatic' }, { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', selectionMode: 'exact' }]
          : [{ id: 'grok-4.6', name: 'Grok 4.6', selectionMode: 'exact' }];
      }
      return [];
    });
  });

  afterEach(() => { document.body.innerHTML = '' });

  it('excludes unknown, disconnected, and undefined-connection providers and exposes safe labels', async() => {
    const selector = new AgentModelSelectorController({
      systemReady: ref(true), loading: ref(false), isRunning: ref(false), modelName: ref(''), modelMode: ref('remote'),
    });

    await selector.start();
    await selector.refresh();
    await nextTick();
    await Promise.resolve();

    expect(selector.providerGroups.value.map(group => group.providerId)).toEqual(['codex', 'grok']);
    expect(selector.providerGroups.value.map(group => group.accessLabel)).toEqual(['Subscription · CLI', 'API · separate billing']);
    expect(selector.providerGroups.value[0].models).toEqual(expect.arrayContaining([
      expect.objectContaining({ modelId: 'codex', selectionMode: 'automatic', providerAccessLabel: 'Subscription · CLI' }),
      expect.objectContaining({ modelId: 'gpt-6.2-sol', selectionMode: 'exact', providerAccessLabel: 'Subscription · CLI' }),
    ]));
    selector.dispose();
  });

  it('refreshes availability after a connection broadcast without changing the local chat choice', async() => {
    const onSelectForChat = vi.fn();
    const isRunning = ref(true);
    const selector = new AgentModelSelectorController({
      systemReady: ref(true), loading: ref(false), isRunning, modelName: ref(''), modelMode: ref('remote'), onSelectForChat,
    });

    await selector.start();
    await selector.refresh();
    await nextTick();
    await Promise.resolve();
    const grok = selector.providerGroups.value.find(group => group.providerId === 'grok')!;
    const chosen = grok.models[0];
    selector.selectModel(chosen);
    const chosenProvider = selector.activePrimaryProvider.value;
    const chosenModel = selector.activeModelId.value;
    expect(onSelectForChat).toHaveBeenCalledTimes(1);

    f.providers = [
      f.providers[0],
      { ...f.providers[1], connected: false, accessMethod: 'unknown', accessLabel: 'Connection unavailable', selectable: false, connectionStatus: 'unknown' },
    ];
    const stateListener = f.on.mock.calls.find(call => call[0] === 'model-provider:state-changed')?.[1] as ((event: unknown, state: unknown) => void) | undefined;
    expect(stateListener).toBeDefined();
    stateListener!({}, { primaryProvider: '', activeModelId: '' });
    await nextTick();
    await Promise.resolve();
    await nextTick();

    expect(selector.providerGroups.value.some(group => group.providerId === 'grok')).toBe(false);
    expect(selector.activePrimaryProvider.value).toBe(chosenProvider);
    expect(selector.activeModelId.value).toBe(chosenModel);
    const callsBeforeStalePick = onSelectForChat.mock.calls.length;
    selector.selectModel(chosen);
    expect(onSelectForChat).toHaveBeenCalledTimes(callsBeforeStalePick);
    expect(selector.activePrimaryProvider.value).toBe(chosenProvider);
    expect(selector.activeModelId.value).toBe(chosenModel);
    expect(isRunning.value).toBe(true);
    selector.dispose();
  });

  it('exposes efforts only for effort-capable providers and preserves chosen effort when selecting an agent', async() => {
    const onSelectForChat = vi.fn();
    f.providers = [
      { id: 'grok', name: 'Grok', connected: true, accessMethod: 'subscription', accessLabel: 'Subscription · OAuth', selectable: true },
      { id: 'openai', name: 'OpenAI', connected: true, accessMethod: 'api-key', accessLabel: 'API · separate billing', selectable: true },
    ];
    f.invoke.mockImplementation(async(channel: string, provider?: string) => {
      if (channel === 'model-provider:get-state') return { primaryProvider: '', activeModelId: '' };
      if (channel === 'agent-definitions:list') return [];
      if (channel === 'model-provider:get-providers') return f.providers;
      if (channel === 'model-provider:get-models') {
        return provider === 'grok'
          ? [{ id: 'grok-4.6', name: 'Grok 4.6', selectionMode: 'exact', efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' }]
          : [{ id: 'gpt-6-api', name: 'GPT-6 API', selectionMode: 'exact', efforts: [{ id: 'high' }], defaultEffort: 'high' }];
      }
      return [];
    });

    const selector = new AgentModelSelectorController({
      systemReady: ref(true), loading: ref(false), isRunning: ref(false), modelName: ref(''), modelMode: ref('remote'), onSelectForChat,
    });
    await selector.start();
    await selector.refresh();
    await nextTick();
    await Promise.resolve();

    const grokOpt = selector.providerGroups.value.find(g => g.providerId === 'grok')!.models[0];
    const openaiOpt = selector.providerGroups.value.find(g => g.providerId === 'openai')!.models[0];
    expect(grokOpt.efforts).toEqual([{ id: 'low' }, { id: 'high' }]);
    expect(openaiOpt.efforts).toBeUndefined();

    // Selecting effort on a non-effort provider drops effort instead of poisoning the thread.
    selector.selectModel({ ...openaiOpt, efforts: [{ id: 'high' }] }, 'high');
    expect(onSelectForChat).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: 'openai', modelId: 'gpt-6-api' }));
    expect(onSelectForChat.mock.calls.at(-1)![0]).not.toHaveProperty('effort');

    // Selecting grok-4.6 + high and then selecting a persona retains both model and effort.
    selector.selectModel(grokOpt, 'high');
    expect(onSelectForChat).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: 'grok', modelId: 'grok-4.6', effort: 'high' }));
    selector.selectAgent({ id: 'a1', slug: 'reviewer', name: 'Reviewer', description: '', provider: 'codex', model: null, modelSlot: null, status: 'production', enabled: true });
    expect(onSelectForChat).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: 'grok', modelId: 'grok-4.6', effort: 'high', agentId: 'reviewer' }));
    selector.dispose();
  });
});

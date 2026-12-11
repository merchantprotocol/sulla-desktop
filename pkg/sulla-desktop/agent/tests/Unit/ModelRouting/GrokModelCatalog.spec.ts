// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../../vault-broker', () => ({ usesContainerVaultAuthority: () => false, configuredVaultBrokerProvider: {} }));
vi.mock('../../../services/IntegrationService', () => ({ getIntegrationService: () => ({ getOAuthAccessToken: async() => 'synthetic-oauth-token' }) }));
vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: async(_key: string, fallback: unknown) => fallback } }));
vi.mock('../../../database/models/MeterableUsageModel', () => ({ MeterableUsageModel: {} }));
vi.mock('@pkg/main/cloud/byoUsageSync', () => ({ ByoUsageSync: {} }));
vi.mock('@pkg/main/firstRun/pendingCredentials', () => ({ getPendingCredential: () => undefined }));
vi.mock('@pkg/utils/firstRunTraceSink', () => ({ firstRunTrace: vi.fn() }));

import { GrokModelCatalog } from '../../../languagemodels/GrokModelCatalog';
import { GROK_CLI_VERSION, GrokService } from '../../../languagemodels/GrokService';
import { effectiveModelChoice } from '../../../languagemodels/threadModelChoice';

describe('GrokModelCatalog', () => {
  it('parses /models-v2 object efforts, canonical order, labels, context, and declared defaults', () => {
    const models = GrokModelCatalog.parseModelsResponse({ models: [
      {
        id: ' grok-4.6 ', name: 'Grok 4.6', description: 'Reasoning model', context_window: 256_000,
        reasoning_efforts: [
          { value: 'high', default: true, description: 'Most careful' },
          { id: 'low' }, { label: 'XHigh', value: 'xhigh' }, 'medium', 'none', 'minimal', 'max', 'ultra', 'bad-token!',
        ],
      },
      { id: 'grok-4.6', name: 'duplicate' },
      { id: ' grok-4.5 ' },
      { id: ' ' },
    ] });

    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      id: 'grok-4.6', name: 'Grok 4.6', description: 'Reasoning model', contextWindow: 256_000,
      defaultEffort: 'high',
    });
    expect(models[0].efforts?.map(level => level.id)).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(models[0].efforts?.find(level => level.id === 'high')).toEqual({ id: 'high', description: 'Most careful' });
    expect(models[1]).toEqual({ id: 'grok-4.5', name: 'Grok 4.5' });
  });

  it('parses /models string efforts and falls back to capability efforts and default fields', () => {
    const models = GrokModelCatalog.parseModelsResponse({ data: [
      { id: 'grok-4.5', reasoning_efforts: ['high', 'low', 'medium'], default_reasoning_effort: 'medium' },
      { id: 'grok-4.4', reasoning_efforts: [], capabilities: { reasoning_effort: ['max', 'low'], default_reasoning_effort: 'max' } },
      { id: 'grok-4.3', capabilities: { reasoning_effort: ['xhigh', 'medium'] }, reasoning_effort: 'xhigh' },
      { id: 'grok-4.2', reasoning_efforts: ['high'], supports_reasoning_effort: false },
    ] });

    expect(models[0]).toMatchObject({ defaultEffort: 'medium' });
    expect(models[0].efforts?.map(level => level.id)).toEqual(['low', 'medium', 'high']);
    expect(models[1]).toMatchObject({ defaultEffort: 'max' });
    expect(models[1].efforts?.map(level => level.id)).toEqual(['low', 'max']);
    expect(models[2]).toMatchObject({ defaultEffort: 'xhigh' });
    expect(models[2].efforts?.map(level => level.id)).toEqual(['medium', 'xhigh']);
    expect(models[3]).not.toHaveProperty('efforts');
  });

  it('tries /models-v2 first, falls back from empty models, caches results, and clears', async() => {
    const transport = { getModels: vi.fn()
      .mockResolvedValueOnce({ models: [] })
      .mockResolvedValueOnce({ data: [{ id: 'grok-4.5' }] })
      .mockResolvedValueOnce({ models: [{ id: 'grok-4.6' }] }) };
    const catalog = new GrokModelCatalog(transport);

    await expect(catalog.list()).resolves.toMatchObject([{ id: 'grok-4.5', name: 'Grok 4.5' }]);
    await expect(catalog.list()).resolves.toHaveLength(1);
    expect(transport.getModels.mock.calls.map(([url]) => url)).toEqual([
      'https://cli-chat-proxy.grok.com/v1/models-v2',
      'https://cli-chat-proxy.grok.com/v1/models',
    ]);
    expect(transport.getModels).toHaveBeenCalledTimes(2);

    catalog.clear();
    await expect(catalog.list()).resolves.toMatchObject([{ id: 'grok-4.6', name: 'Grok 4.6' }]);
    expect(transport.getModels).toHaveBeenCalledTimes(3);
  });

  it('falls back after a failed models-v2 request and never caches an empty failure', async() => {
    const transport = { getModels: vi.fn()
      .mockRejectedValueOnce(new Error('private transport detail'))
      .mockResolvedValueOnce({ data: [{ id: 'grok-4.6' }] })
      .mockRejectedValueOnce(new Error('private transport detail'))
      .mockRejectedValueOnce(new Error('private transport detail'))
      .mockRejectedValueOnce(new Error('private transport detail'))
      .mockRejectedValueOnce(new Error('private transport detail')) };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const catalog = new GrokModelCatalog(transport);

    await expect(catalog.list()).resolves.toHaveLength(1);
    await expect(catalog.list({ forceRefresh: true })).resolves.toEqual([]);
    await expect(catalog.list()).resolves.toEqual([]);
    expect(transport.getModels).toHaveBeenCalledTimes(6);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('private transport detail');
    warn.mockRestore();
  });

  it('sends reasoning.effort on Responses API, reasoning_effort on Chat Completions, bumps CLI version, and allows per-job Grok effort', async() => {
    expect(GROK_CLI_VERSION).toBe('1.0.92');

    const responsesBody = vi.fn(async(url: string, _init: RequestInit) => url.endsWith('/responses')
      ? Response.json({ output_text: 'ok', status: 'completed' })
      : Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
    vi.stubGlobal('fetch', responsesBody);
    try {
      const oauthSvc = new GrokService({ id: 'grok', model: 'grok-4.6', baseUrl: 'https://cli-chat-proxy.grok.com/v1', apiKey: 'synthetic-token', accountId: 'oauth' }, true, false, 'xhigh');
      expect(oauthSvc.getEffort()).toBe('xhigh');
      await oauthSvc.chat([{ role: 'user', content: 'hi' }]);
      const [oauthUrl, oauthInit] = responsesBody.mock.calls[0];
      expect(oauthUrl).toBe('https://cli-chat-proxy.grok.com/v1/responses');
      expect(JSON.parse(String(oauthInit.body))).toMatchObject({ model: 'grok-4.6', reasoning: { effort: 'xhigh' } });

      const meteredSvc = new GrokService({ id: 'grok', model: 'grok-4.6', baseUrl: 'https://api.x.ai/v1', apiKey: 'synthetic-key', accountId: 'api-key' }, false, false, 'high');
      expect(meteredSvc.getEffort()).toBe('high');
      await meteredSvc.chat([{ role: 'user', content: 'hi' }]);
      const [meteredUrl, meteredInit] = responsesBody.mock.calls[1];
      expect(meteredUrl).toBe('https://api.x.ai/v1/chat/completions');
      expect(JSON.parse(String(meteredInit.body))).toMatchObject({ model: 'grok-4.6', reasoning_effort: 'high' });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(effectiveModelChoice({ provider: 'grok', model: 'grok-4.6', effort: 'xhigh' })).toEqual({
      mode: 'pin', provider: 'grok', model: 'grok-4.6', effort: 'xhigh',
    });
  });
});

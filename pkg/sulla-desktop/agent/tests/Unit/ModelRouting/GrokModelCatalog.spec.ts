// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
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
import { GrokClientVersionRejectedError, GrokService } from '../../../languagemodels/GrokService';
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

  it('sends reasoning.effort on Responses API, reasoning_effort on Chat Completions, and allows per-job Grok effort', async() => {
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

  // Story: Jonathon's Grok subscription keeps working because Sulla identifies as the current Grok CLI (2.0.31)
  // Asked: 2026-12-29 · Source: 1.9.0 brief E (provider CLIs on latest), story E-f
  // Catches: subscription requests sent with an old client version that xAI's proxy rejects or answers with a shorter model list
  it('identifies subscription chat and model-list requests as Grok CLI 2.0.31', async() => {
    const fetchMock = vi.fn(async(url: string, _init: RequestInit) => url.includes('/models')
      ? Response.json({ data: [{ id: 'grok-4.6' }] })
      : Response.json({ output_text: 'ok', status: 'completed' }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const svc = new GrokService({ id: 'grok', model: 'grok-4.6', baseUrl: 'https://cli-chat-proxy.grok.com/v1', apiKey: 'synthetic-token', accountId: 'oauth' }, true, false, 'high');
      await svc.chat([{ role: 'user', content: 'hi' }]);
      await new GrokModelCatalog().list({ forceRefresh: true });

      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
      for (const [, init] of fetchMock.mock.calls) {
        const headers = new Headers(init.headers);
        expect(headers.get('x-grok-client-version')).toBe('2.0.31');
        expect(headers.get('x-grok-client-identifier')).toBe('grok-shell');
        expect(headers.get('user-agent')).toContain('grok-shell/2.0.31');
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Story: When xAI raises its minimum Grok client version, Jonathon sees a clear "needs a version bump" error
  // Asked: 2026-12-29 · Source: 1.9.0 brief E (provider CLIs on latest), story E-f
  // Catches: a 426 from the subscription proxy surfacing as a generic failure or an empty model list
  it('turns an HTTP 426 from the subscription proxy into a version-bump error for chat and model discovery', async() => {
    vi.stubGlobal('fetch', vi.fn(async() => new Response('client version too old', { status: 426 })));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const svc = new GrokService({ id: 'grok', model: 'grok-4.6', baseUrl: 'https://cli-chat-proxy.grok.com/v1', apiKey: 'synthetic-token', accountId: 'oauth' }, true, false, 'high');
      await expect(svc.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow(/version needs a bump/i);
      await expect(new GrokModelCatalog().list({ forceRefresh: true })).rejects.toThrow(/version needs a bump/i);
    } finally {
      error.mockRestore();
      vi.unstubAllGlobals();
    }
  });
  // Story: When xAI raises its minimum Grok client version, Jonathon keeps his model picker and sees why it can't refresh
  // Asked: 2026-12-29 · Source: 1.9.0 brief E (provider CLIs on latest), story E-f (epic review fix)
  // Catches: a 426 on refresh blanking a known-good model list, or another account's models leaking in as the fallback
  it('falls back to the last good same-account models on a 426 refresh and surfaces the rejection otherwise', async() => {
    const rejection = new GrokClientVersionRejectedError('HTTP 426: synthetic upgrade required');
    const transport = { getModels: vi.fn()
      .mockResolvedValueOnce({ data: [{ id: 'grok-4.6' }] })
      .mockRejectedValue(rejection) };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const catalog = new GrokModelCatalog(transport);
      const good = await catalog.list({ accountId: 'synthetic-a' });
      expect(good.map(model => model.id)).toEqual(['grok-4.6']);

      await expect(catalog.list({ forceRefresh: true, accountId: 'synthetic-a' })).resolves.toEqual(good);
      await expect(catalog.list({ forceRefresh: true, accountId: 'synthetic-b' })).rejects.toBeInstanceOf(GrokClientVersionRejectedError);
    } finally {
      warn.mockRestore();
    }
  });
});

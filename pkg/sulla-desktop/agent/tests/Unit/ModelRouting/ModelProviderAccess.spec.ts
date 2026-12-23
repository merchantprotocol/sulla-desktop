// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  accounts: {} as Record<string, any[]>,
  active:   {} as Record<string, string>,
  fault:    {} as Record<string, boolean>,
  cli:      {} as Record<string, boolean>,
  cliUnknown: {} as Record<string, boolean>,
  antigravityAuthenticated: false,
  grokLive: [] as any[],
  get:      vi.fn(),
  set:      vi.fn(),
}));

vi.mock('../../../services/IntegrationService', () => ({
  getIntegrationService: () => ({
    getAccounts: async(providerId: string) => {
      if (f.fault[providerId]) throw new Error('vault metadata unavailable');
      return f.accounts[providerId] ?? [];
    },
    getActiveAccountId: async(providerId: string) => f.active[providerId] ?? '',
  }),
}));
vi.mock('../../../services/ServiceLifecycleManager', () => ({ getServiceLifecycleManager: () => ({ on: vi.fn() }) }));
vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: f.get, set: f.set } }));
vi.mock('../../../integrations/catalog', () => ({ integrations: {
  'claude-code': { id: 'claude-code', name: 'Claude Code', category: 'AI Infrastructure', oauth: true, properties: [{ key: 'api_key' }] },
  codex:        { id: 'codex', name: 'OpenAI Codex', category: 'AI Infrastructure', oauth: true, properties: [] },
  grok:        { id: 'grok', name: 'Grok', category: 'AI Infrastructure', oauth: true, properties: [{ key: 'api_key' }] },
  openai:      { id: 'openai', name: 'OpenAI', category: 'AI Infrastructure', properties: [{ key: 'api_key' }] },
  cursor:      { id: 'cursor', name: 'Cursor CLI', category: 'AI Infrastructure', properties: [] },
  antigravity: { id: 'antigravity', name: 'Google Antigravity', category: 'AI Infrastructure', properties: [] },
} }));
vi.mock('../../../integrations/select_box', () => ({ getSelectBoxProvider: vi.fn() }));
vi.mock('../../../tools/models/shared', () => ({ getCliStatus: async(providerId: string) => ({
  installed: f.cli[providerId] === true,
  unavailable: f.cliUnknown[providerId] === true,
  ...(providerId === 'antigravity' ? { authenticated: f.antigravityAuthenticated } : {}),
}) }));
vi.mock('@pkg/main/firstRun/firstRunTrace', () => ({ firstRunTrace: vi.fn() }));
vi.mock('@pkg/main/firstRun/pendingCredentials', () => ({ hasPendingCredential: () => false, getPendingCredential: () => undefined }));
vi.mock('../../../languagemodels/GrokModelCatalog', () => ({ grokModelCatalog: {
  list: async() => f.grokLive,
  clear: vi.fn(),
} }));
vi.mock('../../../languagemodels/sharedModelCatalog', () => ({ sharedModelCatalog: {
  getStatus: () => ({ authority: 'shared-model-catalog', state: 'fresh' }),
  listModels: async(provider: string) => provider === 'codex' ? [
    { id: 'codex', name: 'Auto (CLI default)', selectionMode: 'auto' },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', selectionMode: 'exact' },
  ] : provider === 'claude-code' ? [
    { id: 'claude-code', name: 'Auto (Claude picks)', selectionMode: 'auto' },
    { id: 'claude-opus-5-5', name: 'Opus 5.5', supportedReasoningEfforts: ['high'], selectionMode: 'exact' },
    { id: 'opus', name: 'Opus 5.5 (CLI alias)', supportedReasoningEfforts: ['high'], selectionMode: 'alias' },
  ] : provider === 'grok' ? [
    { id: 'xai/grok-4.6', name: 'Grok 4.6 (API)', selectionMode: 'exact' },
  ] : [],
} }));

import { getModelProviderService } from '../../../services/ModelProviderService';

const account = (accountId: string, connected = true, active = true) => ({ account_id: accountId, connected, active, label: accountId });
const providerFor = async(id: string) => (await getModelProviderService().getAvailableProviders()).find(provider => provider.id === id)!;

describe('ModelProviderService access metadata', () => {
  beforeEach(() => {
    f.accounts = {
      'claude-code': [account('oauth')],
      codex:        [account('oauth')],
      grok:         [account('api-key')],
      openai:       [],
      cursor:       [],
    };
    f.active = { 'claude-code': 'oauth', codex: 'oauth', grok: 'api-key' };
    f.fault = {};
    f.cli = { cursor: true };
    f.cliUnknown = {};
    f.antigravityAuthenticated = false;
    f.grokLive = [];
    f.get.mockReset(); f.set.mockReset();
  });

  it('only offers Antigravity after its CLI verifies the Google sign-in', async() => {
    f.cli.antigravity = true;
    f.fault.antigravity = true;
    expect(await providerFor('antigravity')).toMatchObject({ connected: false, selectable: false });

    f.antigravityAuthenticated = true;
    expect(await providerFor('antigravity')).toMatchObject({ connected: true, selectable: true, accessMethod: 'subscription-cli' });
    expect(await getModelProviderService().getModelsForProvider('antigravity')).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'antigravity', selectionMode: 'automatic' }),
    ]));
  });

  it('labels each selected account lane and only enables a runnable account or CLI', async() => {
    const providers = await getModelProviderService().getAvailableProviders();
    const byId = (id: string) => providers.find(provider => provider.id === id)!;

    expect(byId('claude-code')).toMatchObject({ connected: true, selectable: true, accessMethod: 'subscription-cli', accessLabel: 'Subscription · CLI' });
    expect(byId('codex')).toMatchObject({ connected: true, selectable: true, accessMethod: 'subscription-cli', accessLabel: 'Subscription · CLI' });
    expect(byId('grok')).toMatchObject({ connected: true, selectable: true, accessMethod: 'api-key', accessLabel: 'API · separate billing' });
    expect(byId('cursor')).toMatchObject({ connected: true, selectable: true, accessMethod: 'cli-account', accessLabel: 'CLI account' });
    // No account is a known, unconfigured state, not a transient lookup fault.
    expect(byId('openai')).toMatchObject({ connected: false, selectable: false, accessMethod: 'unknown' });
    expect(byId('openai').connectionStatus).toBeUndefined();
  });

  it('keeps a missing selected account known-unrunnable instead of substituting another connected account', async() => {
    f.accounts['claude-code'] = [account('team-key'), account('oauth', true, false)];
    f.active['claude-code'] = 'missing-active-account';

    const missing = await providerFor('claude-code');
    expect(missing).toMatchObject({ connected: false, selectable: false, accessMethod: 'unknown' });
    expect(missing.connectionStatus).toBeUndefined();

    f.active['claude-code'] = 'team-key';
    expect(await providerFor('claude-code')).toMatchObject({ connected: true, accessMethod: 'api-key', accessLabel: 'API · separate billing' });
  });

  it('keeps a disconnected selected account unrunnable even when another API account is connected', async() => {
    f.accounts['claude-code'] = [account('oauth', false), account('team-key', true, false)];

    const disconnected = await providerFor('claude-code');
    expect(disconnected).toMatchObject({ connected: false, selectable: false, accessMethod: 'unknown' });
    expect(disconnected.connectionStatus).toBeUndefined();
  });

  it('reports a real vault metadata fault as unknown, never as selectable', async() => {
    f.fault.codex = true;

    expect(await providerFor('codex')).toMatchObject({ connected: false, selectable: false, connectionStatus: 'unknown', accessMethod: 'unknown' });
  });

  it('labels Grok by the lane GrokService actually runs: a connected OAuth account wins over a selected API account', async() => {
    f.accounts.grok = [account('api-key'), account('oauth', true, false)];
    f.active.grok = 'api-key';
    expect(await providerFor('grok')).toMatchObject({ connected: true, accessMethod: 'subscription', accessLabel: 'Subscription · OAuth' });

    // A disconnected OAuth account is not used by the runtime; the API account is.
    f.accounts.grok = [account('api-key'), account('oauth', false, false)];
    expect(await providerFor('grok')).toMatchObject({ connected: true, accessMethod: 'api-key', accessLabel: 'API · separate billing' });

    // API-only accounts are separate billing.
    f.accounts.grok = [account('api-key')];
    expect(await providerFor('grok')).toMatchObject({ connected: true, accessMethod: 'api-key', accessLabel: 'API · separate billing' });

    // Selected API account disconnected and no connected OAuth account: fail closed.
    f.accounts.grok = [account('api-key', false), account('oauth', false, false)];
    const closed = await providerFor('grok');
    expect(closed).toMatchObject({ connected: false, selectable: false, accessMethod: 'unknown' });
    expect(closed.connectionStatus).toBeUndefined();
  });

  it('marks the provider auto alias separately from exact model ids', async() => {
    await expect(getModelProviderService().getModelsForProvider('codex', { liveOnly: true })).resolves.toMatchObject([
      { id: 'codex', name: 'Auto (CLI default)', selectionMode: 'automatic', source: 'shared-model-catalog' },
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', selectionMode: 'exact' },
    ]);
  });

  it('classifies Claude CLI family aliases as automatic versions while keeping ids and efforts', async() => {
    await expect(getModelProviderService().getModelsForProvider('claude-code')).resolves.toMatchObject([
      { id: 'claude-code', name: 'Auto (Claude picks)', selectionMode: 'automatic' },
      { id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: [{ id: 'high' }], selectionMode: 'exact' },
      { id: 'opus', name: 'Opus 5.5 (CLI alias)', efforts: [{ id: 'high' }], selectionMode: 'alias' },
    ]);
  });

  it('uses live subscription discovery for Grok OAuth with efforts, keeps API-key on shared catalog, and logs discovered summary without secrets', async() => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      // API-key lane stays on sharedModelCatalog
      await expect(getModelProviderService().getModelsForProvider('grok')).resolves.toMatchObject([
        { id: 'xai/grok-4.6', source: 'shared-model-catalog' },
      ]);

      // Connected OAuth subscription lane discovers live proxy models + efforts
      f.accounts.grok = [account('oauth')];
      f.active.grok = 'oauth';
      f.grokLive = [
        { id: 'grok-4.7-build-fast', name: 'Grok 4.7 Build Fast', efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' },
        { id: 'grok-4.6', name: 'Grok 4.6', efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }], defaultEffort: 'high' },
      ];
      await expect(getModelProviderService().getModelsForProvider('grok')).resolves.toMatchObject([
        { id: 'grok-4.7-build-fast', source: 'private-endpoint', efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high', selectionMode: 'exact' },
        { id: 'grok-4.6', source: 'private-endpoint', efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }], defaultEffort: 'high', selectionMode: 'exact' },
        { id: 'grok', name: 'Auto (Grok picks)', source: 'private-endpoint', selectionMode: 'automatic' },
      ]);
      const lines = log.mock.calls.flat().join('\n');
      expect(lines).toContain('[ModelCatalog] provider=grok source=grok-subscription-proxy');
      expect(lines).toContain('grok-4.6[low,medium,high,xhigh]');
      expect(lines).not.toMatch(/bearer|token|secret/i);
    } finally {
      log.mockRestore();
    }
  });

  // Story: Jonathon keeps a previously connected provider selectable through inconclusive checks, but not after a definite sign-out
  // Asked: 2026-12-23 · Source: PR #4497 brief
  // Catches: a transient CLI timeout or vault lookup fault hiding a provider, or a signed-out provider remaining selectable
  it('keeps last confirmed connections through CLI and vault unknowns, then clears them on definite sign-out', async() => {
    expect(await providerFor('cursor')).toMatchObject({ connected: true, selectable: true });
    f.cliUnknown.cursor = true;
    expect(await providerFor('cursor')).toMatchObject({ connected: true, selectable: true });
    f.cliUnknown.cursor = false;
    f.cli.cursor = false;
    expect(await providerFor('cursor')).toMatchObject({ connected: false, selectable: false });

    expect(await providerFor('codex')).toMatchObject({ connected: true, selectable: true });
    f.fault.codex = true;
    expect(await providerFor('codex')).toMatchObject({ connected: true, selectable: true });
    f.fault.codex = false;
    f.accounts.codex = [account('oauth', false)];
    expect(await providerFor('codex')).toMatchObject({ connected: false, selectable: false });
  });

  // Story: Jonathon never sees a provider as connected when its first check is inconclusive
  // Asked: 2026-12-23 · Source: PR #4497 brief
  // Catches: an unknown result being promoted to connected without any prior successful check
  it('keeps an unknown provider disconnected when it has no previous confirmed connection', async() => {
    f.fault.openai = true;
    expect(await providerFor('openai')).toMatchObject({ connected: false, selectable: false, connectionStatus: 'unknown' });
  });

});

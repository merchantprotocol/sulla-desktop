// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import Module from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  accounts: {} as Record<string, any[]>,
  active:   {} as Record<string, string>,
  fault:    {} as Record<string, boolean>,
  cli:      {} as Record<string, boolean>,
  cliUnknown: {} as Record<string, boolean>,
  antigravityAuthenticated: false,
  grokLive: [] as any[],
  formValues: {} as Record<string, any[]>,
  formFault: {} as Record<string, boolean>,
  handlers: new Map<string, (...args: any[]) => any>(),
  lifecycle: new Map<string, (...args: any[]) => any>(),
  get:      vi.fn(),
  set:      vi.fn(),
  vaultWrite: vi.fn(),
  broadcasts: vi.fn(),
}));

vi.mock('../../../services/IntegrationService', () => ({
  getIntegrationService: () => ({
    setIntegrationValue: f.vaultWrite,
    isAnyAccountConnected: async(providerId: string) => (f.accounts[providerId] ?? []).some(account => account.connected),
    getAccounts: async(providerId: string) => {
      if (f.fault[providerId]) throw new Error('vault metadata unavailable');
      return f.accounts[providerId] ?? [];
    },
    getActiveAccountId: async(providerId: string) => f.active[providerId] ?? '',
    setActiveAccount: async(providerId: string, accountId: string) => { f.active[providerId] = accountId; },
    getFormValues: async(providerId: string) => {
      if (f.formFault[providerId]) throw new Error('vault values unavailable');
      return f.formValues[providerId] ?? [];
    },
  }),
}));
vi.mock('../../../services/ServiceLifecycleManager', () => ({ getServiceLifecycleManager: () => ({ on: (event: string, listener: (...args: any[]) => any) => f.lifecycle.set(event, listener) }) }));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (...args: any[]) => any) => f.handlers.set(channel, handler) },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: f.broadcasts } }] },
}));
vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: f.get, set: f.set } }));
vi.mock('../../../integrations/catalog', () => ({ integrations: {
  'claude-code': { id: 'claude-code', name: 'Claude Code', category: 'AI Infrastructure', oauth: true, properties: [{ key: 'api_key' }] },
  codex:        { id: 'codex', name: 'OpenAI Codex', category: 'AI Infrastructure', oauth: true, properties: [] },
  grok:        { id: 'grok', name: 'Grok', category: 'AI Infrastructure', oauth: true, properties: [{ key: 'api_key' }] },
  openai:      { id: 'openai', name: 'OpenAI', category: 'AI Infrastructure', properties: [{ key: 'api_key' }] },
  cursor:      { id: 'cursor', name: 'Cursor CLI', category: 'AI Infrastructure', properties: [] },
  antigravity: { id: 'antigravity', name: 'Google Antigravity', category: 'AI Infrastructure', properties: [] },
  custom:      { id: 'custom', name: 'Fixture Endpoint', category: 'AI Infrastructure', properties: [{ key: 'api_key' }, { key: 'base_url' }] },
} }));
vi.mock('../../../integrations/select_box', () => ({ getSelectBoxProvider: vi.fn() }));
vi.mock('../../../tools/models/shared', () => ({ getCliStatus: async(providerId: string) => ({
  installed: f.cli[providerId] === true,
  unavailable: f.cliUnknown[providerId] === true,
  ...(providerId === 'antigravity' ? { authenticated: f.antigravityAuthenticated } : {}),
}), clearProviderCliStatus: vi.fn() }));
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

const moduleLoader = Module as unknown as { _load: (request: string, ...args: unknown[]) => unknown };
const originalModuleLoad = moduleLoader._load;
beforeAll(() => {
  moduleLoader._load = function(this: unknown, request: string, ...args: unknown[]) {
    if (request === 'electron') {
      return {
        ipcMain: { handle: (channel: string, handler: (...handlerArgs: any[]) => any) => f.handlers.set(channel, handler) },
        BrowserWindow: { getAllWindows: () => [{ webContents: { send: f.broadcasts } }] },
      };
    }
    return originalModuleLoad.call(this, request, ...args);
  };
});
afterAll(() => { moduleLoader._load = originalModuleLoad; });

const account = (accountId: string, connected = true, active = true) => ({ account_id: accountId, connected, active, label: accountId });
const providerFor = async(id: string) => (await getModelProviderService().getAvailableProviders()).find(provider => provider.id === id)!;

describe('ModelProviderService access metadata', () => {
  beforeEach(async() => {
    f.accounts = {
      'claude-code': [account('oauth')],
      codex:        [account('oauth')],
      grok:         [account('api-key')],
      openai:       [],
      cursor:       [],
      custom:       [account('fixture-account')],
    };
    f.active = { 'claude-code': 'oauth', codex: 'oauth', grok: 'api-key', custom: 'fixture-account' };
    f.fault = {};
    f.cli = { cursor: true };
    f.cliUnknown = {};
    f.antigravityAuthenticated = false;
    f.grokLive = [];
    f.formValues = { custom: [{ property: 'base_url', value: 'https://fixture.invalid/v1' }] };
    f.formFault = {};
    f.get.mockReset(); f.set.mockReset();
    await getModelProviderService().notifyProviderConnectionChanged();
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


  // Story: Jonathon never revives a provider connection from the previously selected account after an account switch
  // Asked: 2026-12-23 · Source: PR #4497 review follow-up
  // Catches: an inconclusive probe after switching accounts reusing the old account's connected state
  it('forgets a provider last-known-good when its active account changes', async() => {
    const service = getModelProviderService();
    expect(await providerFor('codex')).toMatchObject({ connected: true, selectable: true });

    service.registerIpc();
    await f.handlers.get('model-provider:set-active-account')?.({}, 'codex', 'other-fixture-account');
    f.fault.codex = true;

    expect(await providerFor('codex')).toMatchObject({ connected: false, selectable: false, connectionStatus: 'unknown' });
  });

  // Story: Jonathon never revives stale provider connections after sign-in or sign-out state changes
  // Asked: 2026-12-23 · Source: PR #4497 review follow-up
  // Catches: a connection-change notification leaving old last-known-good state eligible for reuse
  it('forgets all last-known-good providers when connection state changes', async() => {
    const service = getModelProviderService();
    f.cli.cursor = true;
    expect(await providerFor('cursor')).toMatchObject({ connected: true, selectable: true });

    await service.notifyProviderConnectionChanged();
    f.cliUnknown.cursor = true;

    expect(await providerFor('cursor')).toMatchObject({ connected: false, selectable: false, connectionStatus: 'unknown' });
  });

  // Story: Jonathon sees a provider stay signed out after changing its connection status, even if the next metadata read is inconclusive
  // Asked: 2026-12-23 · Source: Preferences provider availability chat, review follow-up after PR #4504
  // Catches: connection-status invalidation reviving the previously remembered connected state
  it('does not revive a provider after connection-status invalidation and an inconclusive read', async() => {
    const service = getModelProviderService();
    expect(await providerFor('codex')).toMatchObject({ connected: true, selectable: true });

    f.accounts.codex = [account('oauth', false)];
    await service.notifyProviderConnectionChanged('codex');
    f.fault.codex = true;

    const provider = await providerFor('codex');
    expect(provider).toMatchObject({ connected: false, selectable: false, connectionStatus: 'unknown' });
    expect(provider).not.toHaveProperty('connectionStale');
  });

  // Story: Jonathon never revives provider connections remembered before the vault locked
  // Asked: 2026-12-23 · Source: PR #4497 review follow-up
  // Catches: a locked vault's unknown lookup reusing connection state learned while unlocked
  it('forgets all last-known-good providers when the vault locks', async() => {
    const service = getModelProviderService();
    expect(await providerFor('claude-code')).toMatchObject({ connected: true, selectable: true });

    await service.initialize();
    f.lifecycle.get('vault:state')?.(false);
    f.fault['claude-code'] = true;

    expect(await providerFor('claude-code')).toMatchObject({ connected: false, selectable: false, connectionStatus: 'unknown' });
  });

  // Story: Jonathon keeps a confirmed custom endpoint selectable when its next vault value lookup is inconclusive
  // Asked: 2026-12-23 · Source: PR #4497 review follow-up
  // Catches: a transient custom endpoint value-read failure hiding a previously connected provider
  it('keeps a confirmed custom endpoint connected but marks it stale when form values become unavailable', async() => {
    expect(await providerFor('custom')).toMatchObject({ connected: true, selectable: true });

    f.formFault.custom = true;

    expect(await providerFor('custom')).toMatchObject({ connected: true, selectable: true, connectionStale: true });
  });

  // Story: Jonathon never sees a provider as connected when its first check is inconclusive
  // Asked: 2026-12-23 · Source: PR #4497 brief
  // Catches: an unknown result being promoted to connected without any prior successful check
  it('keeps an unknown provider disconnected when it has no previous confirmed connection', async() => {
    f.fault.openai = true;
    expect(await providerFor('openai')).toMatchObject({ connected: false, selectable: false, connectionStatus: 'unknown' });
  });

});

// Story: Jonathon can use synced provider/model choices immediately without writing them back to the vault.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC4, AC6
// Catches: reconciliation erasing a synced model or triggering a credential write/push-back loop.
it('adopts a newly synced provider and exact model using local settings only', async() => {
  const service = getModelProviderService();
  const previous = service.getState().primaryProvider;
  const provider = previous === 'codex' ? 'claude-code' : 'codex';
  f.accounts = { [provider]: [account('synced')] };
  f.active = { [provider]: 'synced' };
  f.formValues = { [provider]: [{ property: 'model', value: 'synthetic-exact-model' }] };
  f.vaultWrite.mockClear(); f.set.mockClear(); f.broadcasts.mockClear();
  await service.reconcilePrimaryProvider(false);
  expect(service.getState()).toMatchObject({ primaryProvider: provider, activeModelId: 'synthetic-exact-model' });
  expect(f.set).toHaveBeenCalledWith('remoteModel', 'synthetic-exact-model', 'string');
  expect(f.vaultWrite).not.toHaveBeenCalled();
  expect(f.broadcasts).toHaveBeenCalledWith('model-provider:state-changed', expect.anything());
});

// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, it, vi } from 'vitest';

const edge = vi.hoisted(() => ({ metadata: vi.fn(), models: vi.fn(), providerFetch: vi.fn() }));
vi.mock('@pkg/vault-broker', () => ({
  usesContainerVaultAuthority: () => true,
  configuredVaultBrokerProvider: { requireConfiguredCredentialBroker: () => ({ integrationMetadata: edge.metadata }) },
}));
vi.mock('@pkg/agent/database/models/IntegrationValueModel', () => ({ IntegrationValueModel: {} }));
vi.mock('@pkg/agent/integrations/select_box', () => ({ getSelectBoxProvider: vi.fn() }));
vi.mock('@pkg/agent/services/brokeredModelList', () => ({ listProviderModelsBrokered: edge.models, clearBrokeredModelListCache: vi.fn() }));
vi.mock('@pkg/agent/languagemodels/codexModelCatalog', () => ({ clearCodexModelCatalogCache: vi.fn() }));
vi.mock('@pkg/agent/languagemodels/claudeModelCatalog', () => ({ clearClaudeModelCatalogCache: vi.fn() }));
vi.mock('@pkg/agent/languagemodels/providerBroker', () => ({
  loadProviderRuntimeConfig: async() => ({ accountId: 'synced', values: { base_url: 'https://synthetic.invalid' } }),
  issueServiceProviderExecutionContext: async() => ({}),
  providerFetch: edge.providerFetch,
}));
vi.mock('@pkg/agent/languagemodels/GrokService', () => ({
  GROK_SUBSCRIPTION_BASE_URL: 'https://synthetic.invalid',
  grokCliHeaders: () => ({}),
  GrokClientVersionRejectedError: class extends Error {},
}));

import { IntegrationService } from '../../../services/IntegrationService';
import { modelDiscoveryService } from '../../../languagemodels/ModelDiscoveryService';
import { grokModelCatalog } from '../../../languagemodels/GrokModelCatalog';
import { FirstRunAiConnectionStatusCache } from '../../../../main/FirstRunAiConnectionStatusCache';
import { FirstRunAiConnectionStatusRegistry } from '../../../../main/FirstRunAiConnectionStatusRegistry';
import { DesktopVaultPullRefreshCoordinator } from '../../../../main/cloud/vaultSyncV3/DesktopVaultPullRefreshCoordinator';

// Story: Jonathon sees newly synced active accounts, Grok models and connection state without restarting.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC4; Opus SF-4
// Catches: post-pull stale caches or a pre-pull in-flight metadata read poisoning the new active account.
it('refreshes real caches and rejects stale in-flight account cache population', async() => {
  let resolveOld!: (metadata: unknown) => void;
  edge.metadata.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
  edge.metadata.mockResolvedValue({ activeAccountId: 'synced', accounts: [{ accountId: 'synced' }] });
  edge.models.mockResolvedValue({ body: { data: [{ id: 'old-model' }] } });
  edge.providerFetch.mockImplementation(async() => new Response(JSON.stringify({ data: [{ id: 'old-private-model' }] }), { status: 200 }));
  expect((await modelDiscoveryService.fetchModelsForProvider('custom')).map(model => model.id)).toEqual(['old-private-model']);
  const integrations = new IntegrationService();
  const oldRead = integrations.getActiveAccountId('grok');
  expect((await grokModelCatalog.list()).map(model => model.id)).toEqual(['old-model']);
  let pending = ['old-pending-account'];
  const statusCache = new FirstRunAiConnectionStatusCache(async() => ({ pending, connected: true, loading: false }));
  const registry = new FirstRunAiConnectionStatusRegistry();
  registry.register(statusCache);
  await statusCache.get();
  pending = [];
  edge.providerFetch.mockImplementation(async() => new Response(JSON.stringify({ data: [{ id: 'synced-private-model' }] }), { status: 200 }));
  edge.models.mockResolvedValue({ body: { data: [{ id: 'synced-model' }] } });
  const coordinator = new DesktopVaultPullRefreshCoordinator({
    getIntegrationService: () => integrations,
    invalidateAiConnectionStatus: () => registry.invalidate(),
    getModelProviderService: () => ({ isInitialized: () => true, notifyProviderConnectionChanged: async() => undefined, reconcilePrimaryProvider: async() => undefined }),
    subscribeLifecycleEvents: () => undefined,
    logger: { warn: vi.fn() },
  });
  await coordinator.onRecordsApplied(1);
  expect(await integrations.getActiveAccountId('grok')).toBe('synced');
  resolveOld({ activeAccountId: 'old', accounts: [{ accountId: 'old' }] });
  expect(await oldRead).toBe('old');
  expect(await integrations.getActiveAccountId('grok')).toBe('synced');
  expect((await grokModelCatalog.list()).map(model => model.id)).toEqual(['synced-model']);
  expect((await statusCache.get()).pending).toEqual([]);
  expect((await modelDiscoveryService.fetchModelsForProvider('custom')).map(model => model.id)).toEqual(['synced-private-model']);
});

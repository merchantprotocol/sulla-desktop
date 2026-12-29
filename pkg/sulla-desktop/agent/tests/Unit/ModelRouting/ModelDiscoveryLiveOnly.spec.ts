// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  listModels: vi.fn(),
  containerVault: false,
  runtimeConfig: vi.fn(),
  executionContext: vi.fn(),
  providerFetch: vi.fn(),
}));
vi.mock('../../../languagemodels/sharedModelCatalog', () => ({ sharedModelCatalog: {
  listModels: f.listModels,
  getStatus: () => ({ authority: 'shared-model-catalog', state: 'fresh' }),
} }));
vi.mock('@pkg/vault-broker', () => ({ usesContainerVaultAuthority: () => f.containerVault }));
vi.mock('../../../languagemodels/providerBroker', () => ({
  loadProviderRuntimeConfig: f.runtimeConfig,
  issueServiceProviderExecutionContext: f.executionContext,
  providerFetch: f.providerFetch,
}));
vi.mock('../../../services/IntegrationService', () => ({ getIntegrationService: () => ({
  getActiveAccountId: async() => 'kimi-owner',
  getFormValues: async() => [{ property: 'region', value: 'international' }],
}) }));
vi.mock('../../../integrations/catalog', () => ({ integrations: { kimi: {
  id: 'kimi', category: 'AI Infrastructure', properties: [{ key: 'model', selectBoxId: 'kimi_models' }],
} } }));
vi.mock('../../../integrations/select_box', () => ({ getSelectBoxProvider: vi.fn() }));
vi.mock('../../../tools/models/shared', () => ({ getCliStatus: vi.fn() }));
vi.mock('@pkg/main/firstRun/pendingCredentials', () => ({ hasPendingCredential: () => false }));
vi.mock('@pkg/main/firstRun/firstRunTrace', () => ({ firstRunTrace: vi.fn() }));
vi.mock('../../../services/ServiceLifecycleManager', () => ({ getServiceLifecycleManager: () => ({ on: vi.fn() }) }));
vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: vi.fn(), set: vi.fn() } }));

import { ModelDiscoveryService } from '../../../languagemodels/ModelDiscoveryService';
import { getModelProviderService } from '../../../services/ModelProviderService';

beforeEach(() => {
  f.listModels.mockReset();
  f.containerVault = false;
  f.runtimeConfig.mockReset();
  f.executionContext.mockReset();
  f.providerFetch.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe('model discovery under the shared Cloud catalog', () => {
  // Sulla Cloud's shared catalog is the listing authority for public providers; account
  // discovery and bundled fallbacks were removed, so a refresh never calls the provider.
  it('lists a public provider from the shared catalog without any provider request', async() => {
    // risk: credential egress — listing models must not send an account key to the provider.
    const fetch = vi.fn(async() => new Response(JSON.stringify({ data: [{ id: 'leaked' }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    f.listModels.mockResolvedValue([{ id: 'deepseek-chat', name: 'DeepSeek Chat', contextWindow: 64_000 }]);
    const service = new ModelDiscoveryService();

    for (const liveOnly of [false, true]) {
      await expect(service.fetchModelsForProvider('deepseek', 'key', { liveOnly })).resolves.toEqual([
        { id: 'deepseek-chat', name: 'DeepSeek Chat', provider: 'deepseek', capabilities: undefined, contextLength: 64_000 },
      ]);
    }
    expect(f.listModels).toHaveBeenCalledWith('deepseek');
    expect(fetch).not.toHaveBeenCalled();
    expect(f.providerFetch).not.toHaveBeenCalled();
  });

  it('returns an empty catalog as empty instead of inventing fallback models', async() => {
    f.listModels.mockResolvedValue([]);
    await expect(new ModelDiscoveryService().fetchModelsForProvider('cohere', 'key', { liveOnly: true })).resolves.toEqual([]);
  });

  it('serves AI Models refresh for a connected public provider from the shared catalog', async() => {
    // risk: data accuracy — the secure-vault account lane must not bypass Cloud for public metadata.
    f.containerVault = true;
    f.listModels.mockResolvedValue([{ id: 'moonshot-new', name: 'Moonshot New' }]);

    const models = await getModelProviderService().getModelsForProvider('kimi', { liveOnly: true });

    expect(models).toEqual([expect.objectContaining({ id: 'moonshot-new', name: 'Moonshot New', selectionMode: 'exact', source: 'shared-model-catalog' })]);
    expect(f.listModels).toHaveBeenCalledWith('kimi');
    expect(f.providerFetch).not.toHaveBeenCalled();
    expect(f.runtimeConfig).not.toHaveBeenCalled();
  });
});

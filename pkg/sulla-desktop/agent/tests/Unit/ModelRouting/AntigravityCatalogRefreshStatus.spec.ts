// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ runCommand: vi.fn(), get: vi.fn(), set: vi.fn() }));

vi.mock('../../../tools/util/CommandRunner', () => ({ runCommand: f.runCommand }));
vi.mock('../../../languagemodels/antigravityCliConfig', () => ({ antigravityGuestCommand: (args: string) => `agy ${ args }` }));
vi.mock('../../../languagemodels/AntigravityModelCatalog', () => ({ antigravityModelCatalog: { seedFromOutput: vi.fn(), clear: vi.fn() } }));
vi.mock('../../../languagemodels/ModelDiscoveryService', () => ({ modelDiscoveryService: { getSupportedProviders: () => ['antigravity'] } }));
vi.mock('../../../integrations/catalog', () => ({ integrations: {
  antigravity: { id: 'antigravity', name: 'Google Antigravity', description: 'fixture', category: 'AI Infrastructure' },
} }));
vi.mock('../../../services/IntegrationService', () => ({ getIntegrationService: () => ({
  initialize: vi.fn(async() => undefined),
  isAnyAccountConnected: vi.fn(async() => false),
  getAccounts: vi.fn(async() => []),
  getActiveAccountId: vi.fn(async() => undefined),
}) }));
vi.mock('../../../languagemodels/index', () => ({ PROVIDER_FACTORIES: { antigravity: {} } }));
vi.mock('../../../languagemodels/sharedModelCatalog', () => ({ sharedModelCatalog: { refreshNow: vi.fn(async() => undefined) } }));
vi.mock('../../../languagemodels/GrokModelCatalog', () => ({ grokModelCatalog: { clear: vi.fn() } }));
vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: f.get, set: f.set } }));

import { ModelRouter, type EditableState } from '../../../languagemodels/modelRouter';
import { getProviderRuntimeStatus } from '../../../tools/models/shared';

const saved: EditableState = {
  agentsList: [], subconsciousList: [],
  classes: { frontier: [], standard: [], fast: [], coding: [], subconscious: [], local: [] },
  followProviderOrder: { frontier: true, standard: true, fast: true, coding: true, subconscious: false, local: true },
  neverUse: [],
};

describe('Antigravity catalog refresh status', () => {
  beforeEach(() => {
    f.runCommand.mockReset();
    f.get.mockImplementation(async(key: string, fallback: unknown) => key === 'modelRouting' ? saved : fallback);
    f.set.mockResolvedValue(undefined);
  });

  // Story: Jonathon keeps Google Antigravity selectable when Refresh Models meets a transient VM timeout
  // Asked: 2026-12-23 · Source: Preferences provider availability chat, review follow-up after PR #4504
  // Catches: refreshCatalog clearing the confirmed sign-in instead of expiring only its probe cache
  it('keeps runtime status connected when refreshCatalog reprobes during a transient failure', async() => {
    f.runCommand
      .mockResolvedValueOnce({ exitCode: 0, stdout: '1.5.29', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: '--input-format --output-format', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'gemini-4-neon\n', stderr: '' })
      .mockResolvedValueOnce({ exitCode: -1, stdout: '', stderr: '[timeout] killed' });

    await expect(getProviderRuntimeStatus('antigravity')).resolves.toMatchObject({ connected: true });

    const router = new ModelRouter(() => ({
      getAvailableProviders: async() => {
        const status = await getProviderRuntimeStatus('antigravity');
        return [{ id: 'antigravity', connected: status?.connected === true }];
      },
      getModelsForProvider: async() => [{ id: 'antigravity', name: 'Auto' }],
    }));

    await expect(router.refreshCatalog()).resolves.toMatchObject({
      checks: [{ provider: 'antigravity', status: 'refreshed' }],
    });
    await expect(getProviderRuntimeStatus('antigravity')).resolves.toMatchObject({ connected: true });
    expect(f.runCommand).toHaveBeenCalledTimes(4);
  });
});

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';

import AgentIntegrationDetail from '../../AgentIntegrationDetail.vue';
import { BuiltInIntegrationPanels } from './BuiltInIntegrationPanels';
import { IntegrationPanelRegistry } from './IntegrationPanelRegistry';

import type { ExtensionUIContribution } from '@pkg/agent/extensions/ExtensionUIRegistry';

const detailMocks = vi.hoisted(() => {
  const integration = {
    id: 'clerk', name: 'Clerk', description: 'Clerk account settings', category: 'Authentication',
    paid: false, sort: 1, beta: false, comingSoon: false, version: '1.0.0', developer: 'Praxeic',
    properties: [], connected: false, lastUpdated: '2026-12-30', media: [], features: [],
  };
  return {
    integration,
    integrationService: {
      initialize: vi.fn(async() => undefined),
      getAccounts: vi.fn(async() => [{ integration_id: 'clerk', account_id: 'org', label: 'Clerk Org', active: true, connected: true }]),
      getActiveAccountId: vi.fn(async() => 'org'),
      getSelectOptions: vi.fn(async() => []),
      isAnyAccountConnected: vi.fn(async() => false),
    },
    extensionService: {
      initialize: vi.fn(async() => undefined),
      getExtensionIntegrations: vi.fn(() => []),
    },
  };
});

vi.mock('@pkg/agent/integrations/catalog', () => ({ integrations: { clerk: detailMocks.integration } }));
vi.mock('@pkg/agent/services/IntegrationService', () => ({ getIntegrationService: () => detailMocks.integrationService }));
vi.mock('@pkg/agent/services/ExtensionService', () => ({ getExtensionService: () => detailMocks.extensionService }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(async() => []), on: vi.fn(), removeListener: vi.fn() } }));
vi.mock('vue-router', () => ({ useRoute: () => ({ params: { id: 'clerk' } }), useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@pkg/composables/useConfigurationLoad', async() => {
  const { ref } = await import('vue');
  return {
    ConfigurationLoadPolicy: class { isVaultLocked() { return false; } },
    useConfigurationLoad: (load: () => Promise<void>) => {
      const loading = ref(true);
      const error = ref('');
      return {
        loading,
        error,
        start: async() => {
          try { await load() } finally { loading.value = false }
        },
      };
    },
  };
});
vi.mock('@pkg/composables/useOAuthConnection', () => ({ useOAuthConnection: () => ({ start: vi.fn(async() => false), state: { errorMessage: '' } }) }));
vi.mock('@pkg/composables/useTheme', async() => {
  const { ref } = await import('vue');
  return {
    useTheme: () => ({ isDark: ref(false), toggleTheme: vi.fn(), currentTheme: ref('default-light'), setTheme: vi.fn(), availableThemes: [], themeGroups: [] }),
  };
});
vi.mock('@pkg/vault-broker', () => ({ usesContainerVaultAuthority: () => false }));
vi.mock('@pkg/utils/dateFormat', () => ({ formatFuzzyTime: () => 'today' }));
vi.mock('@pkg/components/settings/ConfigurationLoadState.vue', () => ({ default: { name: 'ConfigurationLoadState', template: '<div />' } }));
vi.mock('@pkg/components/YouTubePlayer.vue', () => ({ default: { name: 'YouTubePlayer', template: '<div />' } }));
vi.mock('../../agent/AgentHeader.vue', () => ({ default: { name: 'AgentHeader', template: '<div />' } }));
vi.mock('./PluginIntegrationPanelFrame.vue', () => ({ default: { name: 'PluginIntegrationPanelFrame', template: '<div />' } }));
vi.mock('../ClerkIntegrationSettings.vue', () => ({ default: { name: 'ClerkIntegrationSettings', template: '<div data-testid="clerk-settings-panel">Clerk settings</div>' } }));

const pluginPanel = (overrides: Partial<ExtensionUIContribution> = {}): ExtensionUIContribution => ({
  extensionId: 'function:repo-map', slot: 'integration_panel', id: 'repos', label: 'Repos', component: 'panel.html', integration: 'slack', order: 30, ...overrides,
});

describe('IntegrationPanelRegistry', () => {
  it('keeps Clerk on the Account tab with accounts hidden and no extra tabs (unchanged behaviour)', () => {
    const layout = new BuiltInIntegrationPanels().createRegistry().layoutFor('clerk');
    expect(layout.accountPanel).toMatchObject({ id: 'clerk-settings', placement: 'account', hidesAccounts: true, source: { kind: 'builtin' } });
    expect(layout.tabs).toEqual([]);
  });

  // risk: Clerk account correctness — the custom settings panel replaces both generic account UI and its vault-backed refresh.
  it('renders Clerk settings in the account section, hides generic accounts, and skips account refresh', async() => {
    detailMocks.integrationService.getAccounts.mockClear();
    const wrapper = mount(AgentIntegrationDetail, { props: { integrationId: 'clerk', embedded: true } });
    await flushPromises();

    expect(wrapper.find('[data-testid="clerk-settings-panel"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('Your accounts');
    expect(detailMocks.integrationService.getAccounts).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it('gives Slack Routing then Activity tabs and leaves its Account tab to the generic form', () => {
    const layout = new BuiltInIntegrationPanels().createRegistry().layoutFor('slack');
    expect(layout.accountPanel).toBeNull();
    expect(layout.tabs.map(tab => tab.title)).toEqual(['Routing', 'Activity']);
  });

  it('shows no panels for integrations nobody registered', () => {
    expect(new BuiltInIntegrationPanels().createRegistry().layoutFor('github')).toEqual({ accountPanel: null, tabs: [] });
  });

  it('adds plugin integration panels as sandboxed tabs in order', () => {
    const registry = new BuiltInIntegrationPanels().createRegistry();
    registry.setPluginContributions([pluginPanel(), pluginPanel({ id: 'first', label: 'First', order: 5 })]);
    const tabs = registry.layoutFor('slack').tabs;
    expect(tabs.map(tab => tab.title)).toEqual(['First', 'Routing', 'Activity', 'Repos']);
    expect(tabs[3]).toMatchObject({ id: 'function:repo-map:repos', placement: 'tab', source: { kind: 'plugin', extensionId: 'function:repo-map', panelId: 'repos' } });
  });

  it('never lets a plugin take over the Account tab or another slot', () => {
    const registry = new IntegrationPanelRegistry();
    registry.setPluginContributions([
      pluginPanel({ integration: 'clerk' }),
      pluginPanel({ slot: 'settings_tab', id: 'other' }),
      pluginPanel({ id: 'no-integration', integration: undefined }),
    ]);
    expect(registry.layoutFor('clerk')).toMatchObject({ accountPanel: null, tabs: [{ placement: 'tab' }] });
    expect(registry.panelsFor('slack')).toEqual([]);
  });

  it('replaces plugin panels on reload so uninstalled plugins disappear', () => {
    const registry = new IntegrationPanelRegistry();
    registry.setPluginContributions([pluginPanel()]);
    registry.setPluginContributions([]);
    expect(registry.panelsFor('slack')).toEqual([]);
  });
});

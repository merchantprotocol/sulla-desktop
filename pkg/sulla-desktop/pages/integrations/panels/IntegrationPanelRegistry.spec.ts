// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));

import { BuiltInIntegrationPanels } from './BuiltInIntegrationPanels';
import { IntegrationPanelRegistry } from './IntegrationPanelRegistry';

import type { ExtensionUIContribution } from '@pkg/agent/extensions/ExtensionUIRegistry';

const pluginPanel = (overrides: Partial<ExtensionUIContribution> = {}): ExtensionUIContribution => ({
  extensionId: 'function:repo-map', slot: 'integration_panel', id: 'repos', label: 'Repos', component: 'panel.html', integration: 'slack', order: 30, ...overrides,
});

describe('IntegrationPanelRegistry', () => {
  it('keeps Clerk on the Account tab with accounts hidden and no extra tabs (unchanged behaviour)', () => {
    const layout = new BuiltInIntegrationPanels().createRegistry().layoutFor('clerk');
    expect(layout.accountPanel).toMatchObject({ id: 'clerk-settings', placement: 'account', hidesAccounts: true, source: { kind: 'builtin' } });
    expect(layout.tabs).toEqual([]);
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

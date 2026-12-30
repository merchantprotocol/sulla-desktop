// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ExtensionUIContribution } from '@pkg/agent/extensions/ExtensionUIRegistry';

import type { Component } from 'vue';

/**
 * Where a panel shows on an integration's detail page.
 * - `account`: replaces the built-in connect form on the Account tab (Clerk's own settings form).
 * - `tab`: its own tab after Account (Slack Routing, plugin panels).
 */
export type IntegrationPanelPlacement = 'account' | 'tab';

export type IntegrationPanelSource =
  | { kind: 'builtin'; component: Component }
  | { kind: 'plugin'; extensionId: string; panelId: string };

export interface IntegrationPanel {
  /** Unique per integration, e.g. `routing` or `function:my-plugin:repo-map`. */
  id:             string;
  integrationId:  string;
  /** Tab label. */
  title:          string;
  order:          number;
  placement:      IntegrationPanelPlacement;
  /** Account panels only: also hide the generic "Your accounts" list. */
  hidesAccounts?: boolean;
  source:         IntegrationPanelSource;
}

export interface IntegrationPanelLayout {
  accountPanel: IntegrationPanel | null;
  /** Extra tabs after Account, in order. Empty means the page shows no tab bar. */
  tabs:         IntegrationPanel[];
}

/**
 * Maps an integration id to the extra settings panels its detail page shows.
 * Built-in panels register in code; marketplace plugins contribute `integration_panel` UI entries
 * through their function manifest, which become sandboxed plugin panels here. Plugins can only add
 * tabs: they can never replace the Account tab or a built-in panel.
 */
export class IntegrationPanelRegistry {
  private readonly builtIns = new Map<string, IntegrationPanel>();
  private readonly plugins = new Map<string, IntegrationPanel>();

  registerBuiltIn(panel: Omit<IntegrationPanel, 'source'> & { component: Component }): void {
    const { component, ...rest } = panel;
    this.builtIns.set(this.key(panel.integrationId, panel.id), Object.freeze({ ...rest, source: { kind: 'builtin' as const, component } }));
  }

  /** Replaces every plugin panel with the given contributions; anything that isn't a valid integration panel is ignored. */
  setPluginContributions(contributions: readonly ExtensionUIContribution[]): void {
    this.plugins.clear();
    for (const item of contributions) {
      const integrationId = item.integration?.trim();
      if (item.slot !== 'integration_panel' || !integrationId || !item.id || !item.label) continue;
      const id = `${ item.extensionId }:${ item.id }`;
      this.plugins.set(this.key(integrationId, id), Object.freeze({
        id,
        integrationId,
        title:     item.label,
        order:     Number.isFinite(item.order) ? Number(item.order) : 100,
        placement: 'tab',
        source:    { kind: 'plugin' as const, extensionId: item.extensionId, panelId: item.id },
      }));
    }
  }

  panelsFor(integrationId: string): IntegrationPanel[] {
    return [...this.builtIns.values(), ...this.plugins.values()]
      .filter(panel => panel.integrationId === integrationId)
      .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  }

  layoutFor(integrationId: string): IntegrationPanelLayout {
    const panels = this.panelsFor(integrationId);
    return {
      accountPanel: panels.find(panel => panel.placement === 'account' && panel.source.kind === 'builtin') ?? null,
      tabs:         panels.filter(panel => panel.placement === 'tab'),
    };
  }

  private key(integrationId: string, panelId: string): string {
    return `${ integrationId }\u0000${ panelId }`;
  }
}

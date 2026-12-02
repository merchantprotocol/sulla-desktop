// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { computed, ref, watch, type ComputedRef, type WatchStopHandle } from 'vue';

import type { PluginContributionStore } from '@pkg/composables/plugins/PluginContributionStore';

/** The ModeRail's extension item shape (pages/chat/components/chrome/ModeRail.vue). */
export interface PluginRailItem {
  extensionId: string;
  id:          string;
  label:       string;
  icon?:       string;
  iconDataUrl?: string;
  component:   string;
  tooltip?:    string;
}

/** Rail items from plugins are namespaced so they never collide with function extensions. */
export const PLUGIN_RAIL_PREFIX = 'plugin:';
export const OPEN_EXTENSION_UI_EVENT = 'sulla:open-extension-ui';

export interface PluginSidebarEvents {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

/**
 * Plugin sidebar_entry items on the global rail, and which one's page is open in the
 * window-level plugin pane. Clicking a rail item dispatches `sulla:open-extension-ui`;
 * this controller is its listener for plugin items. A plugin that stops being active
 * leaves the rail and closes its pane at once.
 */
export class PluginSidebarController {
  readonly openPluginId = ref<string | null>(null);
  readonly railItems: ComputedRef<PluginRailItem[]>;
  private stopWatch: WatchStopHandle | null = null;

  constructor(private readonly store: PluginContributionStore, private readonly events: PluginSidebarEvents) {
    // Icons stay generic on the rail: ModeRail renders `icon` as inline SVG, and plugin
    // icons may only be shown through <img src> (contract Amendment 3).
    this.railItems = computed(() => this.store.forSlot('sidebar_entry').map(item => ({
      extensionId: `${ PLUGIN_RAIL_PREFIX }${ item.pluginId }`,
      id:          'sidebar_entry',
      label:       item.contribution.title,
      iconDataUrl: item.iconDataUrl,
      component:   item.contribution.entry,
      tooltip:     `${ item.contribution.title } · ${ item.pluginName }`,
    })));
  }

  static isPluginItem(item: { extensionId?: unknown } | null | undefined): boolean {
    return typeof item?.extensionId === 'string' && item.extensionId.startsWith(PLUGIN_RAIL_PREFIX);
  }

  static pluginIdOf(item: { extensionId: string }): string {
    return item.extensionId.slice(PLUGIN_RAIL_PREFIX.length);
  }

  start(): void {
    if (this.stopWatch) return;
    this.events.addEventListener(OPEN_EXTENSION_UI_EVENT, this.onOpen);
    this.stopWatch = watch(() => this.store.plugins.value, () => {
      const id = this.openPluginId.value;
      if (id && !this.store.find(id, 'sidebar_entry')) this.close();
    });
  }

  stop(): void {
    if (!this.stopWatch) return;
    this.stopWatch();
    this.stopWatch = null;
    this.events.removeEventListener(OPEN_EXTENSION_UI_EVENT, this.onOpen);
  }

  /** Opens the plugin's sidebar page; clicking the open one again closes it. */
  open(pluginId: string): boolean {
    if (!this.store.find(pluginId, 'sidebar_entry')) return false;
    this.openPluginId.value = this.openPluginId.value === pluginId ? null : pluginId;
    return true;
  }

  close(): void {
    this.openPluginId.value = null;
  }

  private readonly onOpen = (event: Event): void => {
    const detail = (event as CustomEvent<{ extensionId?: unknown }>).detail;
    if (!PluginSidebarController.isPluginItem(detail)) return;
    this.open(PluginSidebarController.pluginIdOf(detail as { extensionId: string }));
  };
}

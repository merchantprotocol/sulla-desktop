// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { inject, onBeforeUnmount, provide, ref, type InjectionKey, type Ref } from 'vue';

import type { PluginListItem } from '@pkg/shared/plugins/PluginHostIpc';
import type { PluginContributions, PluginSlot } from '@pkg/shared/plugins/PluginManifest';

/** The host IPC surface the store needs: list installed plugins and hear when that list changes. */
export interface PluginContributionIpc {
  invoke(channel: 'plugins:list'): Promise<PluginListItem[]>;
  on(channel: 'plugins:changed', listener: () => void): unknown;
  removeListener(channel: 'plugins:changed', listener: () => void): unknown;
}

/** One enabled plugin's contribution to one UI slot. */
export interface PluginSlotContribution<S extends PluginSlot = PluginSlot> {
  pluginId:     string;
  pluginName:   string;
  version:      string;
  slot:         S;
  contribution: NonNullable<PluginContributions[S]>;
  /** The plugin's icon as an image data URL; render only through `<img :src>`. */
  iconDataUrl?: string;
}

/**
 * TODO(contract Amendment 3): PR3 adds `iconDataUrl` to PluginListItem in
 * shared/plugins/PluginHostIpc.ts; drop this local extension once that lands.
 */
type PluginListRow = PluginListItem & { iconDataUrl?: unknown };

/** PNG or SVG data URLs only (main caps the file at 64 KB; encoding can roughly double that). */
const ICON_DATA_URL = /^data:image\/(?:png|svg\+xml)[;,]/;
const ICON_MAX_LENGTH = 192 * 1024;

const KEY: InjectionKey<PluginContributionStore> = Symbol('PluginContributionStore');

/**
 * Installed plugins as the app chrome sees them. Only enabled plugins whose files still
 * match their install-time hash contribute to any slot. Disabling, uninstalling or an
 * integrity failure removes a plugin's contributions as soon as `plugins:changed` arrives.
 */
export class PluginContributionStore {
  readonly plugins: Ref<PluginListItem[]> = ref([]);
  readonly error = ref('');
  private started = false;
  private generation = 0;

  constructor(private readonly ipc: PluginContributionIpc) {}

  /** Shares one store with every descendant; reuses an ancestor's store when there is one. */
  static provide(ipc: PluginContributionIpc): PluginContributionStore {
    const existing = inject(KEY, null);
    if (existing) return existing;
    const store = new PluginContributionStore(ipc);
    provide(KEY, store);
    store.start();
    onBeforeUnmount(() => store.stop());
    return store;
  }

  /** The nearest provided store, if any. Needs no IPC, so chrome can render without one. */
  static inject(): PluginContributionStore | null {
    return inject(KEY, null);
  }

  /** The nearest provided store, or a component-owned one when none was provided. */
  static use(ipc: PluginContributionIpc): PluginContributionStore {
    const shared = inject(KEY, null);
    if (shared) return shared;
    const own = new PluginContributionStore(ipc);
    own.start();
    onBeforeUnmount(() => own.stop());
    return own;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.ipc.on('plugins:changed', this.onChanged);
    void this.refresh();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.generation++;
    this.ipc.removeListener('plugins:changed', this.onChanged);
  }

  async refresh(): Promise<void> {
    const generation = ++this.generation;
    try {
      const rows = await this.ipc.invoke('plugins:list');
      if (generation !== this.generation) return;
      this.plugins.value = Array.isArray(rows) ? rows : [];
      this.error.value = '';
    } catch (error) {
      if (generation !== this.generation) return;
      // Fail closed: a plugin list we cannot read shows no plugin UI.
      this.plugins.value = [];
      this.error.value = error instanceof Error ? error.message : String(error);
    }
  }

  /** True when the plugin is installed, enabled and intact. */
  isActive(pluginId: string): boolean {
    return this.plugins.value.some(plugin => plugin.id === pluginId && this.contributes(plugin));
  }

  /** Every active plugin's contribution to `slot`, in install-list order. */
  forSlot<S extends PluginSlot>(slot: S): PluginSlotContribution<S>[] {
    return this.plugins.value.flatMap((plugin): PluginSlotContribution<S>[] => {
      if (!this.contributes(plugin)) return [];
      const contribution = plugin.manifest?.contributions?.[slot];
      if (!contribution) return [];
      const item: PluginSlotContribution<S> = {
        pluginId: plugin.id, pluginName: plugin.name, version: plugin.version, slot, contribution: contribution as NonNullable<PluginContributions[S]>,
      };
      const icon = this.iconOf(plugin);
      if (icon) item.iconDataUrl = icon;
      return [item];
    });
  }

  /** One plugin's contribution to `slot`, only while that plugin is active. */
  find<S extends PluginSlot>(pluginId: string, slot: S): PluginSlotContribution<S> | undefined {
    return this.forSlot(slot).find(item => item.pluginId === pluginId);
  }

  private iconOf(plugin: PluginListRow): string | undefined {
    const icon = plugin.iconDataUrl;
    return typeof icon === 'string' && icon.length <= ICON_MAX_LENGTH && ICON_DATA_URL.test(icon) ? icon : undefined;
  }

  private contributes(plugin: PluginListItem): boolean {
    return plugin.enabled === true && !plugin.integrityError && plugin.manifest?.id === plugin.id;
  }

  private readonly onChanged = (): void => {
    void this.refresh();
  };
}

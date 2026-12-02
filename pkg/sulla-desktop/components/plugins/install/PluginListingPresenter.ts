// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PLUGIN_SLOTS, type PluginSlot } from '@pkg/shared/plugins/PluginManifest';
import type { MarketplaceBrowseRow } from '@pkg/typings/electron-ipc';

export interface PluginListingPresentation {
  id:          string;
  name:        string;
  version:     string;
  author:      string;
  description: string;
  permissions: string[];
  permissionDetailsKnown: boolean;
  origins:     string[];
  slots:       PluginSlot[];
}

/** Reads plugin details from the signed marketplace manifest and its browse summary. */
export class PluginListingPresenter {
  present(row: MarketplaceBrowseRow, manifestValue: Record<string, unknown>): PluginListingPresentation {
    const root = this.record(manifestValue);
    const nested = this.record(root.pluginManifest ?? root.plugin_manifest ?? root.plugin);
    const source = Object.keys(nested).length ? nested : root;
    const summary = this.record(row.summary);
    const author = this.record(source.author ?? root.author);
    const network = this.record(source.network ?? root.network);
    const contributions = this.record(source.contributions ?? root.contributions);
    const rawPermissions = source.permissions ?? root.permissions ?? summary.permissions;
    const permissions = Array.isArray(rawPermissions)
      ? rawPermissions.filter((permission): permission is string => typeof permission === 'string')
      : [];
    const rawOrigins = network.origins ?? root.networkOrigins ?? root.network_origins ?? summary.networkOrigins;
    const rawSlots = source.slots ?? root.slots ?? summary.slots;
    const contributionSlots = Object.keys(contributions);
    const slots = [...new Set([
      ...(Array.isArray(rawSlots) ? rawSlots.filter((slot): slot is PluginSlot => typeof slot === 'string' && PLUGIN_SLOTS.includes(slot as PluginSlot)) : []),
      ...contributionSlots.filter((slot): slot is PluginSlot => PLUGIN_SLOTS.includes(slot as PluginSlot)),
    ])];

    return {
      id:          this.text(source.id ?? source.pluginId ?? root.pluginId ?? row.slug, row.slug),
      name:        this.text(source.name, row.name),
      version:     this.text(source.version, row.version),
      author:      this.text(author.name ?? source.authorName ?? root.author_display, row.author_display ?? 'Marketplace publisher'),
      description: this.text(source.description, row.description ?? row.tagline ?? ''),
      permissions,
      permissionDetailsKnown: Array.isArray(rawPermissions),
      origins: Array.isArray(rawOrigins) ? rawOrigins.filter((origin): origin is string => typeof origin === 'string') : [],
      slots,
    };
  }

  static slotDescription(slot: PluginSlot): { label: string; description: string } {
    switch (slot) {
    case 'chat_header_action': return { label: 'Chat header icon', description: 'A plugin action in the chat header.' };
    case 'chat_side_panel': return { label: 'Right-side panel', description: 'A panel beside the active chat.' };
    case 'settings_page': return { label: 'Settings page', description: 'A page inside Settings › Plugins.' };
    case 'sidebar_entry': return { label: 'Left rail entry', description: 'A plugin view opened from the left rail.' };
    }
  }

  private record(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  }

  private text(value: unknown, fallback: string): string {
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
  }
}

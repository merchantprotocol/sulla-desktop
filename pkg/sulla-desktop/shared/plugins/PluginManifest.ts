// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PluginPermission } from './PluginPermissions';

/** Contract v1 plugin manifest, read from `sulla-plugin.json` at the package root. */
export const PLUGIN_MANIFEST_FILE = 'sulla-plugin.json';
export const PLUGIN_API_VERSION = 'sulla-plugin/v1';
export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9.-]{2,63}$/;
/** Max unzipped package size. */
export const PLUGIN_PACKAGE_MAX_BYTES = 20 * 1024 * 1024;

export const PLUGIN_SLOTS = ['chat_header_action', 'chat_side_panel', 'settings_page', 'sidebar_entry'] as const;
export type PluginSlot = typeof PLUGIN_SLOTS[number];

/** Slots that render a page and so must name an entry HTML file. */
export const PLUGIN_VIEW_SLOTS = ['chat_side_panel', 'settings_page', 'sidebar_entry'] as const;
export type PluginViewSlot = typeof PLUGIN_VIEW_SLOTS[number];

export interface PluginAuthor {
  name: string;
  url?: string;
}

export interface PluginChatHeaderAction {
  title: string;
  icon?: string;
  /** The view slot this header button toggles. */
  opens: 'chat_side_panel';
}

export interface PluginChatSidePanel {
  title: string;
  entry: string;
  defaultWidth?: number;
}

export interface PluginSettingsPage {
  title: string;
  entry: string;
}

export interface PluginSidebarEntry {
  title: string;
  icon?: string;
  entry: string;
}

export interface PluginContributions {
  chat_header_action?: PluginChatHeaderAction;
  chat_side_panel?:    PluginChatSidePanel;
  settings_page?:      PluginSettingsPage;
  sidebar_entry?:      PluginSidebarEntry;
}

export interface PluginNetwork {
  /** `https` origins only. A non-empty list requires the `network` permission. */
  origins: string[];
}

export interface PluginManifest {
  apiVersion:    typeof PLUGIN_API_VERSION;
  id:            string;
  name:          string;
  version:       string;
  author:        PluginAuthor;
  description?:  string;
  icon?:         string;
  /** Semver range of the host plugin API the plugin needs, e.g. `^1.0.0`. */
  sullaApi:      string;
  permissions:   PluginPermission[];
  network:       PluginNetwork;
  contributions: PluginContributions;
}

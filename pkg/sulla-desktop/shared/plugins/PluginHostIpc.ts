// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ArtifactItem, ResultItem } from './PluginBridgeProtocol';
import type { PluginManifest, PluginSlot } from './PluginManifest';
import type { PluginPermission } from './PluginPermissions';

/** Payloads for the trusted host renderer <-> main `plugins:*` / `plugin-host:*` channels. */

export interface PluginGrants {
  /** Permission-set hash of the manifest the user consented to. */
  permHash:    string;
  /** Current effective grants, after user revocations. */
  permissions: PluginPermission[];
  /** Original consent set; retained across revokes so Undo can restore only prior consent. */
  consentedPermissions?: PluginPermission[];
}

export interface PluginListItem {
  id:              string;
  name:            string;
  version:         string;
  enabled:         boolean;
  installedAt:     string;
  previousVersion: string | null;
  manifest:        PluginManifest;
  grants:          PluginGrants | null;
  /** Set when the installed files no longer match their install-time hash. */
  integrityError:  string | null;
  /**
   * Plugin icon (manifest icon, else a contribution icon) read by main from the installed,
   * integrity-checked version: `.svg`/`.png` only, max 64 KB, as a `data:` URL. Render only via
   * `<img src>`, never as inline SVG/HTML. Null when absent or not allowed.
   */
  iconDataUrl?:    string | null;
}

export interface PluginSetEnabledPayload { id: string; enabled: boolean }
export interface PluginIdPayload { id: string }
export interface PluginGrantRevokePayload { id: string; permission: PluginPermission }
export interface PluginGrantRestorePayload { id: string; permission: PluginPermission }

export interface PluginInstallPreviewPayload { templateId: string }
export interface PluginInstallPreview {
  /** Opaque, single-use main-process ticket for this exact signed, staged package. */
  ticketId:    string;
  manifest:    PluginManifest;
  permissions: PluginPermission[];
  /** Hash of the manifest permission set, for display/diagnostics; never authorizes an install. */
  permHash:    string;
  /** keyId of the pinned publisher key that signed the bundle. */
  signedBy:    string;
  version:     string;
}

export interface PluginInstallPayload { ticketId: string }
export interface PluginInstallResult {
  id:               string;
  version:          string;
  alreadyInstalled: boolean;
  previousVersion:  string | null;
}

/**
 * `webContentsId` is the guest's id (renderer: `webview.getWebContentsId()` after did-attach). Main binds
 * only a plugin-partition guest of `pluginId` whose hostWebContents is the sender (contract Amendment 2).
 */
export interface PluginBindViewPayload { viewId: string; pluginId: string; slot: PluginSlot; threadId: string; webContentsId: number }
export interface PluginUnbindViewPayload { viewId: string }

/** Renderer-only chat data the host pushes to main for the active thread. */
export interface PluginProjectionPayload {
  threadId:  string;
  artifacts: ArtifactItem[];
  results:   ResultItem[];
  runIds:    string[];
}

export type PluginViewStatus = 'ok' | 'errored' | 'crashed' | 'unresponsive' | 'flooded' | 'disabled';
export interface PluginViewStatusEvent { viewId: string; pluginId: string; status: PluginViewStatus }

export type PluginNavigateKind = 'message' | 'decision' | 'artifact' | 'file';
export interface PluginHostNavigateEvent { threadId: string; kind: PluginNavigateKind; id: string }

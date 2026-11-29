// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WebContentsView } from 'electron';

import type { CreatedVaultView } from './VaultRendererFactory';

export interface VaultViewReservation {
  ownerId:    string;
  windowId:   number;
  generation: number;
}

export interface VaultTabHost {
  observeLayout(listener: (bounds: Electron.Rectangle | null, raised: boolean) => void): () => void;
  onDisposed(listener: () => void): (() => void) | null;
}

export interface VaultWindowState {
  view: WebContentsView | null;
  bounds: Electron.Rectangle | null;
  hostBounds: Electron.Rectangle | null | undefined;
  hostCleanup: (() => void) | null;
  attached: boolean;
  ready: boolean;
  isolatedSession: Electron.Session | null;
  preparedView: CreatedVaultView | null;
  preparingView: Promise<void> | null;
  ownerId: string | null;
  attachedOwnerId: string | null;
  generation: number;
  themeCss: string;
  themeKey: string | null;
  themeUpdate: Promise<void>;
  keepAliveTimer: ReturnType<typeof setTimeout> | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  sessionExpiresAt: number | null;
  targetUrl: string | null;
  /** Generation of the open that last started a load in `view`; a newer open taking the view over changes it. */
  loadGeneration: number | null;
  window: Electron.BrowserWindow;
}

export interface VaultOpenTimings {
  requestedAt: number;
  waitUntilStartedMs: number;
  createHumanSessionMs: number;
  createViewMs: number;
  onLoadURLComplete?: (durationMs: number) => void;
}
export type VaultViewExitReason =
  | 'reservation stale before view show'
  | 'view validation failed'
  | 'reservation superseded during view creation'
  | 'tab host disposed before attachment'
  | 'reservation superseded while loading vault UI'
  | 'reservation superseded after view load failure'
  | 'reservation superseded before view attach'
  | 'open aborted during view creation'
  | 'open aborted while loading vault UI';

/** Which cleanup wiped an isolated session; the only detail its failure log may carry. */
export type VaultStorageCleanup = 'abandoned view' | 'released view' | 'discarded view';

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import Logging from '@pkg/utils/logging';
import type { WebContentsView } from 'electron';

import type { VaultWindowState } from './vaultViewTypes';

import { vaultThemeCss } from '@pkg/shared/vaultTheme';

const console = Logging.sulla;

/** Paints the host app's theme into one window's isolated vault view, one CSS insert at a time. */
export class VaultViewTheme {
  paint(state: VaultWindowState, view: WebContentsView): Promise<void> {
    return this.apply(state, view).catch(error => console.warn('Vault theme update failed', error));
  }

  /** Presentation must never prevent the isolated vault UI from opening. */
  cssOrUnthemed(theme: unknown, operation: 'open' | 'update'): string {
    if (theme === undefined) return '';
    try {
      return vaultThemeCss(theme);
    } catch (error) {
      console.warn(`Invalid vault theme during ${ operation }; opening without theme`, error);
      return '';
    }
  }

  apply(state: VaultWindowState, view: WebContentsView): Promise<void> {
    const update = state.themeUpdate.then(() => this.insert(state, view));
    state.themeUpdate = update.catch(() => {});
    return update;
  }

  private async insert(state: VaultWindowState, view: WebContentsView): Promise<void> {
    if (state.view !== view || view.webContents.isDestroyed() || !state.themeCss) return;
    const previous = state.themeKey;
    const key = await view.webContents.insertCSS(state.themeCss);
    if (state.view !== view || view.webContents.isDestroyed()) return;
    state.themeKey = key;
    if (previous) await view.webContents.removeInsertedCSS(previous);
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import Logging from '@pkg/utils/logging';

import type { CreatedVaultView } from './VaultRendererFactory';
import type { VaultStorageCleanup } from './vaultViewTypes';

const console = Logging.sulla;

/** Closes vault renderers nobody will adopt and wipes their isolated sessions. */
export class VaultViewDisposer {
  discardCreated(created: CreatedVaultView): void {
    if (!created.view.webContents.isDestroyed()) created.view.webContents.close();
    this.clearSessionStorage(created.session, 'discarded view');
  }

  /**
   * Wipes a closed view's isolated session in the background. A native rejection must not
   * become an unhandled rejection in main; it logs an allowlisted label and elapsed time only.
   */
  clearSessionStorage(session: Electron.Session | null, cleanup: VaultStorageCleanup): void {
    if (!session) return;
    const startedAt = performance.now();
    const logFailure = () => console.warn(`[VaultView] ${ cleanup } storage cleanup failed elapsedMs=${ Math.max(0, Math.round(performance.now() - startedAt)) }`);
    try {
      session.clearStorageData().catch(logFailure);
    } catch {
      logFailure();
    }
  }
}

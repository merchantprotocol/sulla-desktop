// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { VaultWindowState } from './vaultViewTypes';

/** Places one window's isolated vault view over its owner's tab, clipped to the tab host. */
export class VaultViewPlacement {
  place(state: VaultWindowState, raised = false): void {
    const { window, view, bounds, hostBounds } = state;
    if (!state.ready || !view || !bounds || window.isDestroyed()) return;

    // A nested WebContentsView can load yet remain behind its host on macOS.
    // Place the isolated view in the window and clip it to its owner's tab.
    const x = hostBounds ? Math.max(0, bounds.x) : bounds.x;
    const y = hostBounds ? Math.max(0, bounds.y) : bounds.y;
    const width = hostBounds ? Math.min(hostBounds.width, bounds.x + bounds.width) - x : bounds.width;
    const height = hostBounds ? Math.min(hostBounds.height, bounds.y + bounds.height) - y : bounds.height;
    if (hostBounds === null || width < 1 || height < 1) {
      this.detach(state);
      return;
    }
    view.setBounds({ x: x + (hostBounds?.x ?? 0), y: y + (hostBounds?.y ?? 0), width, height });
    if (!state.attached || raised) {
      if (!state.attached) window.setContentProtection(true);
      window.contentView.addChildView(view);
      state.attached = true;
    }
  }

  detach(state: VaultWindowState): void {
    if (state.attached && state.view && !state.window.isDestroyed()) {
      state.window.contentView.removeChildView(state.view);
      state.window.setContentProtection(false);
    }
    state.attached = false;
  }
}

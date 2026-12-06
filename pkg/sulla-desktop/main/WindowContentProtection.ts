// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BrowserWindow } from 'electron';

/** Give each owner one hold; only the last release disables native protection. */
export class WindowContentProtection {
  private static readonly shared = new WindowContentProtection();
  private readonly owners = new WeakMap<BrowserWindow, Set<object>>();

  static processWide(): WindowContentProtection {
    return this.shared;
  }

  acquire(window: BrowserWindow, owner: object): void {
    if (window.isDestroyed()) return;
    const existing = this.owners.get(window);
    if (existing) {
      existing.add(owner);
      return;
    }

    // This is best-effort OS protection; macOS ScreenCaptureKit can ignore it.
    window.setContentProtection(true);
    this.owners.set(window, new Set([owner]));
  }

  release(window: BrowserWindow, owner: object): void {
    const existing = this.owners.get(window);
    if (!existing?.has(owner)) return;
    if (existing.size === 1) {
      if (!window.isDestroyed()) window.setContentProtection(false);
      this.owners.delete(window);
    } else {
      existing.delete(owner);
    }
  }
}

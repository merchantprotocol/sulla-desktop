// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { VAULT_HTTPS_ORIGIN } from '@pkg/main/vaultTls';

/** Decides which URLs and bounds a vault view may take, and when a new open can reuse the loaded page. */
export class VaultViewTarget {
  constructor(private readonly origin: string = VAULT_HTTPS_ORIGIN) {}

  /** Auth grants are single-use boot material; a live session already exchanged its grant. */
  samePage(previous: URL, next: URL): boolean {
    if (previous.origin !== next.origin || previous.pathname !== next.pathname) return false;
    const stable = (params: URLSearchParams) => [...params.entries()]
      .filter(([key]) => key !== 'grant' && key !== 'csrf')
      .sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv));
    return JSON.stringify(stable(previous.searchParams)) === JSON.stringify(stable(next.searchParams)) &&
      JSON.stringify(stable(new URLSearchParams(previous.hash.slice(1)))) === JSON.stringify(stable(new URLSearchParams(next.hash.slice(1))));
  }

  validateUrl(raw: string): URL {
    const url = new URL(raw);
    if (url.origin !== this.origin || !url.pathname.startsWith('/vault/')) throw new Error('Invalid vault UI URL');
    return url;
  }

  validateBounds(bounds: Electron.Rectangle): Electron.Rectangle {
    const values = [bounds?.x, bounds?.y, bounds?.width, bounds?.height];
    if (!values.every(Number.isFinite) || bounds.width < 1 || bounds.height < 1) throw new Error('Invalid vault view bounds');
    return { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
  }
}

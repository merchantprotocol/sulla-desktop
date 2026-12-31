// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LinkStats } from './RealMacLink';

export interface MacLinkStatsSource { stats(): LinkStats }
export interface MacLinkIpcMain {
  handle(channel: string, listener: (_event: unknown) => unknown): void;
  removeHandler(channel: string): void;
}

/** Debug-only aggregate latency snapshot; no message bodies or peer data are exposed. */
export class MacLinkStatsIpcController {
  static readonly CHANNEL = 'mac-link:stats';

  constructor(private readonly ipcMain: MacLinkIpcMain, private readonly source: MacLinkStatsSource) {}

  register(): void {
    this.ipcMain.removeHandler(MacLinkStatsIpcController.CHANNEL);
    this.ipcMain.handle(MacLinkStatsIpcController.CHANNEL, () => this.source.stats());
  }

  unregister(): void {
    this.ipcMain.removeHandler(MacLinkStatsIpcController.CHANNEL);
  }
}

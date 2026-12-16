// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { InjectionKey } from 'vue';

import type { TabOpenRendererMark } from '@pkg/shared/TabOpenTiming';
import type { IpcRendererSender } from '@pkg/utils/ipcRenderer';

export const TAB_OPEN_TELEMETRY_KEY: InjectionKey<TabOpenTelemetryClient | null> = Symbol('tab-open-telemetry');

/** Sends at most one fire-and-forget mark per renderer stage for this hosted tab. */
export class TabOpenTelemetryClient {
  private readonly sent = new Set<TabOpenRendererMark>();

  constructor(
    private readonly tabId: string,
    private readonly ipc: IpcRendererSender,
  ) {}

  mark(mark: TabOpenRendererMark, timestamp = Date.now()): void {
    if (!this.tabId || this.sent.has(mark)) return;
    this.sent.add(mark);
    this.ipc.send('internal-tab-view:open-timing', this.tabId, mark, timestamp);
  }
}

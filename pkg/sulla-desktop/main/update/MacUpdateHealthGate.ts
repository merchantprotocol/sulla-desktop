// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// "Sulla" is a trademark. See TRADEMARK.md.

import type { UpdateChannelState } from './channelState';

export interface MacUpdateReadinessEvents {
  once(event: 'sulla-managed-services-ready', listener: () => void): unknown;
}

export interface MacUpdateHealthGateOptions {
  platform(): string;
  events: MacUpdateReadinessEvents;
  recordHealthyUpdate(): UpdateChannelState | undefined;
  onHealthyUpdate(result: UpdateChannelState['lastUpdateResult']): void;
  logger: { info(message: string): void; error(message: string, error?: unknown): void };
}

/** Publishes the update health handshake only after the real core-services readiness event. */
export class MacUpdateHealthGate {
  private listening = false;
  private readonly options: MacUpdateHealthGateOptions;

  constructor(options: MacUpdateHealthGateOptions) {
    this.options = options;
  }

  start(): void {
    if (this.listening || this.options.platform() !== 'darwin') return;
    this.listening = true;
    this.options.events.once('sulla-managed-services-ready', this.onManagedServicesReady);
  }

  private readonly onManagedServicesReady = (): void => {
    try {
      const state = this.options.recordHealthyUpdate();
      if (state?.lastUpdateResult?.status !== 'completed') return;
      this.options.logger.info(`[update] health handshake complete for ${ state.lastUpdateResult.newVersion } after managed services became ready`);
      this.options.onHealthyUpdate(state.lastUpdateResult);
    } catch (error) {
      this.options.logger.error('[update] could not record macOS update health handshake', error);
    }
  };
}

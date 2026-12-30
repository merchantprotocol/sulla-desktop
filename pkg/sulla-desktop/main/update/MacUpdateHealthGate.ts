// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// "Sulla" is a trademark. See TRADEMARK.md.

import type { UpdateChannelState } from './channelState';

export interface MacUpdateReadinessEvents {
  once(event: 'sulla-managed-services-ready' | 'first-run-awaiting-welcome', listener: () => void): unknown;
}

export interface MacUpdateHealthGateOptions {
  platform(): string;
  events: MacUpdateReadinessEvents;
  recordHealthyUpdate(): UpdateChannelState | undefined;
  onHealthyUpdate(result: UpdateChannelState['lastUpdateResult']): void;
  logger: { info(message: string): void; error(message: string, error?: unknown): void };
}

/** Publishes the update health handshake after backend readiness or a loaded, backend-deferred Welcome screen. */
export class MacUpdateHealthGate {
  private listening = false;
  private handshakeComplete = false;
  private readonly options: MacUpdateHealthGateOptions;

  constructor(options: MacUpdateHealthGateOptions) {
    this.options = options;
  }

  start(): void {
    if (this.listening || this.options.platform() !== 'darwin') return;
    this.listening = true;
    this.options.events.once('sulla-managed-services-ready', this.onManagedServicesReady);
    this.options.events.once('first-run-awaiting-welcome', this.onFirstRunAwaitingWelcome);
  }

  private readonly onManagedServicesReady = (): void => {
    this.completeHandshake('sulla-managed-services-ready');
  };

  private readonly onFirstRunAwaitingWelcome = (): void => {
    this.completeHandshake('first-run-awaiting-welcome');
  };

  private completeHandshake(signal: 'sulla-managed-services-ready' | 'first-run-awaiting-welcome'): void {
    if (this.handshakeComplete) return;

    try {
      const state = this.options.recordHealthyUpdate();
      if (state?.lastUpdateResult?.status !== 'completed') return;
      this.handshakeComplete = true;
      const detail = signal === 'first-run-awaiting-welcome'
        ? 'first-run Welcome loaded (backend deferred until setup)'
        : 'after managed services became ready';

      this.options.logger.info(`[update] health handshake complete for ${ state.lastUpdateResult.newVersion }: ${ detail }`);
      this.options.onHealthyUpdate(state.lastUpdateResult);
    } catch (error) {
      this.options.logger.error('[update] could not record macOS update health handshake', error);
    }
  };
}

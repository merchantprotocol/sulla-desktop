// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { app } from 'electron';

export type SupportUpdateChannel = 'lts' | 'nightly';

export interface SupportUpdateState {
  phase:             string;
  currentVersion:    string;
  configured:        boolean;
  updaterEnabled:    boolean;
  isPackaged:        boolean;
  updateAvailable:   boolean;
  channel:           SupportUpdateChannel;
  availableVersion?: string;
  pinnedVersion?:    string;
  progress?:         { percent?: number };
  error?:            string;
  lastUpdateResult?: unknown;
  [key: string]:     unknown;
}

export interface SupportUpdateStatus {
  currentVersion:    string;
  channel:           SupportUpdateChannel;
  pinnedVersion?:    string;
  available?:        string;
  downloading?:      number;
  status:            string;
  error?:            string;
  lastUpdateResult?: unknown;
}

export interface SupportUpdateAdapter {
  getState(): SupportUpdateState;
  installUpdate(): Promise<void>;
  status(): SupportUpdateStatus;
  setChannel(
    channel: SupportUpdateChannel,
    options: { pinnedVersion?: string; setBy: 'support' | 'user' },
  ): Promise<SupportUpdateState>;
  checkAndInstall(): Promise<SupportUpdateState>;
}

/**
 * Decouples Support Center and Remote Support from main/update/UpdateManager.
 * In the full Desktop app, SupportMainAppWiring registers the real updater adapter;
 * in standalone Support mode, read methods report disabled status and mutating actions fail closed.
 */
export class SupportUpdateBridge {
  private static readonly STANDALONE_UNAVAILABLE_ERROR = 'Updates are unavailable in standalone Support mode.';

  private adapter: SupportUpdateAdapter | null = null;

  register(adapter: SupportUpdateAdapter): void {
    this.adapter = adapter;
  }

  reset(): void {
    this.adapter = null;
  }

  getState(): SupportUpdateState {
    if (this.adapter) {
      return this.adapter.getState();
    }

    return {
      phase:           'disabled',
      currentVersion:  app.getVersion(),
      configured:      false,
      updaterEnabled:  false,
      isPackaged:      app.isPackaged,
      updateAvailable: false,
      channel:         'lts',
    };
  }

  status(): SupportUpdateStatus {
    if (this.adapter) {
      return this.adapter.status();
    }

    return {
      currentVersion: app.getVersion(),
      channel:        'lts',
      status:         'disabled',
    };
  }

  async installUpdate(): Promise<void> {
    if (!this.adapter) {
      throw new Error(SupportUpdateBridge.STANDALONE_UNAVAILABLE_ERROR);
    }

    await this.adapter.installUpdate();
  }

  async setChannel(
    channel: SupportUpdateChannel,
    options: { pinnedVersion?: string; setBy: 'support' | 'user' },
  ): Promise<SupportUpdateState> {
    if (!this.adapter) {
      throw new Error(SupportUpdateBridge.STANDALONE_UNAVAILABLE_ERROR);
    }

    return this.adapter.setChannel(channel, options);
  }

  async checkAndInstall(): Promise<SupportUpdateState> {
    if (!this.adapter) {
      throw new Error(SupportUpdateBridge.STANDALONE_UNAVAILABLE_ERROR);
    }

    return this.adapter.checkAndInstall();
  }
}

export const supportUpdateBridge = new SupportUpdateBridge();

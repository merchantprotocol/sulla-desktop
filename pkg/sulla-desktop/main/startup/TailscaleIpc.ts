// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { TailscaleIpcController } from '@pkg/main/tailscale/TailscaleIpcController';
import Logging from '@pkg/utils/logging';

import type { MainProcessIpcContext, MainProcessIpcStep } from './MainProcessIpcContext';
import type { SullaTailscale } from '@pkg/main/tailscale/SullaTailscale';

const console = Logging.sulla;

/** Installs Tailscale IPC before windows open and restores a previously enabled backend. */
export class TailscaleIpc implements MainProcessIpcStep {
  readonly name = 'tailscale';

  async register(ctx: MainProcessIpcContext): Promise<void> {
    const { SullaTailscale } = await import('@pkg/main/tailscale/SullaTailscale');
    const tailscale = SullaTailscale.instance();
    new TailscaleIpcController(ctx.ipc, tailscale).register();
    void this.startAfterSettingsReady(tailscale).catch(error => {
      console.error('[Tailscale] Could not restore the enabled backend after settings bootstrap:', error);
    });
  }

  private async startAfterSettingsReady(tailscale: SullaTailscale): Promise<void> {
    const { getServiceLifecycleManager } = await import('@pkg/agent/services/ServiceLifecycleManager');
    await getServiceLifecycleManager().waitUntilStarted('database-manager', 3 * 60_000);

    const { SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel');
    await SullaSettingsModel.bootstrap();
    await tailscale.start();
  }
}

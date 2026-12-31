// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { TailscaleIpcController } from '@pkg/main/tailscale/TailscaleIpcController';

import type { MainProcessIpcContext, MainProcessIpcStep } from './MainProcessIpcContext';

/** Installs Tailscale IPC before windows open and restores a previously enabled backend. */
export class TailscaleIpc implements MainProcessIpcStep {
  readonly name = 'tailscale';

  async register(ctx: MainProcessIpcContext): Promise<void> {
    const { SullaTailscale } = await import('@pkg/main/tailscale/SullaTailscale');
    const tailscale = SullaTailscale.instance();
    new TailscaleIpcController(ctx.ipc, tailscale).register();
    await tailscale.start();
  }
}

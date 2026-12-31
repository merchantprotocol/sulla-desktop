// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { TailscaleBinaryLocator } from './TailscaleBinaryLocator';
import { TailscaleLocalClient } from './TailscaleLocalClient';
import { NodeCommandExecutor } from './TailscaleProcess';

import type { TailscaleStatusResponse } from './TailscaleLocalClient';
import type { CommandExecutor } from './TailscaleProcess';

export interface SystemTailscaleSession {
  binary: string;
  status: TailscaleStatusResponse;
}

/** Detects an already running, signed-in OS-managed Tailscale app without starting or modifying it. */
export class SystemTailscaleDetector {
  constructor(
    private readonly locator: TailscaleBinaryLocator = new TailscaleBinaryLocator(),
    private readonly executor: CommandExecutor = new NodeCommandExecutor(),
  ) {}

  /** Returns the first reachable system CLI whose daemon is signed in and Running. */
  async findSignedIn(): Promise<SystemTailscaleSession | null> {
    for (const binary of this.locator.systemCliCandidates()) {
      if (!(await this.locator.systemCandidateExists(binary))) continue;
      try {
        const status = await new TailscaleLocalClient({ binary, baseArgs: [] }, this.executor).status(1_500);
        if (status.BackendState === 'Running' || status.BackendState === 'NeedsMachineAuth') return { binary, status };
      } catch { /* a present CLI with no active system daemon is not a usable system backend */ }
    }
    return null;
  }
}

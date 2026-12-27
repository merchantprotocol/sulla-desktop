// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { getGuestRuntimeIdentity, runGuest, type GuestRuntimeIdentity } from '../GuestRuntimeTransport';

import type { GuestIdentityProvider, WorkspaceGuestCommands } from './SharedWorkspaceTypes';

/**
 * Production adapter: the same `sulla-runtime exec --` channel (with its
 * transport retry and disk-full mapping) every guest step already uses.
 */
export class GuestRuntimeWorkspaceCommands implements WorkspaceGuestCommands, GuestIdentityProvider {
  run(args: string[], input?: string | Buffer, timeoutMs?: number): Promise<string> {
    return runGuest(args, input, timeoutMs);
  }

  identity(): Promise<GuestRuntimeIdentity> {
    return getGuestRuntimeIdentity();
  }
}

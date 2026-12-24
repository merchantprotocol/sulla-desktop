// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { WorkspaceLockTimeoutError } from './SharedWorkspaceErrors';

/** `flock -E` exit code for "lock not acquired in time"; distinct from any command's own exit. */
export const LOCK_CONFLICT_EXIT = 75;

export type GuestLockMode = 'exclusive' | 'shared';

/**
 * Builds guest argv that holds a kernel flock for exactly the lifetime of one
 * command. The lock belongs to the guest process, so a Sulla crash, a killed
 * exec channel or a VM stop releases it: there is no lock file to go stale.
 */
export class GuestWorkspaceLock {
  wrap(lockPath: string, mode: GuestLockMode, waitSeconds: number, args: string[]): string[] {
    return [
      'flock', mode === 'exclusive' ? '-x' : '-s',
      '-w', String(Math.max(0, Math.floor(waitSeconds))),
      '-E', String(LOCK_CONFLICT_EXIT),
      lockPath, ...args,
    ];
  }

  /** Maps a guest failure with the conflict exit code to a clear timeout error. */
  translate(error: unknown, lockPath: string, waitSeconds: number): unknown {
    return (error as { exitCode?: unknown })?.exitCode === LOCK_CONFLICT_EXIT
      ? new WorkspaceLockTimeoutError(lockPath, waitSeconds)
      : error;
  }
}

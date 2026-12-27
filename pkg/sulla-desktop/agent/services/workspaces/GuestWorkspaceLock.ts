// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DEADLINE_EXIT } from './ContainerCommandDeadline';
import { WorkspaceCommandTimeoutError, WorkspaceLockTimeoutError } from './SharedWorkspaceErrors';

/** `flock -E` exit code for "lock not acquired in time"; distinct from any command's own exit. */
export const LOCK_CONFLICT_EXIT = 75;

export type GuestLockMode = 'exclusive' | 'shared';

/**
 * Builds argv that holds a kernel flock for exactly the lifetime of one
 * command and every child it leaves running (they inherit the lock fd).
 *
 * Commands that run in a workspace container are wrapped INSIDE the
 * container (`docker exec … timeout … flock <lock> sh -c …`): the lock lives
 * as long as the git/yarn process it protects, not as long as the docker
 * exec client. The state dir is bind-mounted at the same path, so these
 * locks and the guest-side ones (lease swaps, reset wipe) are the same
 * kernel lock. Nothing is ever left behind to go stale.
 */
export class GuestWorkspaceLock {
  wrap(lockPath: string, mode: GuestLockMode, waitSeconds: number, args: string[]): string[] {
    return this.wrapAll([lockPath], mode, waitSeconds, args);
  }

  /** Nested flocks, outermost first (callers keep the global order ensure < git < packages-gate < packages). */
  wrapAll(lockPaths: string[], mode: GuestLockMode, waitSeconds: number, args: string[]): string[] {
    return lockPaths.reduceRight((inner, lockPath) => this.wrapOne(lockPath, mode, waitSeconds, inner), args);
  }

  private wrapOne(lockPath: string, mode: GuestLockMode, waitSeconds: number, args: string[]): string[] {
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

  /** Maps the in-container `timeout` exit code to WorkspaceCommandTimeoutError. */
  translateDeadline(error: unknown, label: string, seconds: number): unknown {
    return (error as { exitCode?: unknown })?.exitCode === DEADLINE_EXIT
      ? new WorkspaceCommandTimeoutError(label, seconds)
      : error;
  }
}

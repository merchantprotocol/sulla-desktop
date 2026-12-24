// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { GuestWorkspaceLock, type GuestLockMode } from './GuestWorkspaceLock';
import type { WorkspaceGuestCommands } from './SharedWorkspaceTypes';

export interface ContainerScriptOptions {
  cwd?:       string;
  timeoutMs?: number;
  input?:     string | Buffer;
  /** Guest flock held for the whole `docker exec`; released when it exits, however it exits. */
  lock?:      { path: string; mode: GuestLockMode; waitSeconds: number };
  /** Run as container root (only for one-time volume ownership fixes). */
  asRoot?:    boolean;
}

/**
 * Runs a `sh -c` script inside a workspace container through the guest
 * channel. Arguments are passed positionally (`$1`, `$2`, ...) and never
 * interpolated into the script text, so branch names and paths cannot inject.
 */
export class WorkspaceContainerShell {
  constructor(
    private readonly guest: WorkspaceGuestCommands,
    private readonly locks: GuestWorkspaceLock = new GuestWorkspaceLock(),
  ) {}

  async script(container: string, label: string, script: string, args: string[], options: ContainerScriptOptions = {}): Promise<string> {
    const exec = ['docker', 'exec', ...(options.input !== undefined ? ['--interactive'] : []),
      ...(options.asRoot ? ['--user', '0:0'] : []),
      ...(options.cwd ? ['--workdir', options.cwd] : []),
      container, 'sh', '-c', script, label, ...args];
    return this.guestRun(options.lock ? this.locks.wrap(options.lock.path, options.lock.mode, options.lock.waitSeconds, exec) : exec, options);
  }

  /** A script that runs on the guest itself (docker CLI, flock, df), not in a container. */
  async guestScript(label: string, script: string, args: string[], options: Omit<ContainerScriptOptions, 'cwd' | 'asRoot'> = {}): Promise<string> {
    const command = ['sh', '-c', script, label, ...args];
    return this.guestRun(options.lock ? this.locks.wrap(options.lock.path, options.lock.mode, options.lock.waitSeconds, command) : command, options);
  }

  private async guestRun(args: string[], options: ContainerScriptOptions): Promise<string> {
    try {
      return await this.guest.run(args, options.input, options.timeoutMs);
    } catch (error) {
      throw options.lock ? this.locks.translate(error, options.lock.path, options.lock.waitSeconds) : error;
    }
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ContainerCommandDeadline, DEFAULT_GUEST_TIMEOUT_MS } from './ContainerCommandDeadline';
import { GuestWorkspaceLock, type GuestLockMode } from './GuestWorkspaceLock';
import type { WorkspaceGuestCommands } from './SharedWorkspaceTypes';

export interface ContainerLock { path: string; mode: GuestLockMode; waitSeconds: number }

export interface ContainerScriptOptions {
  cwd?:       string;
  /** Host timeout. In a container the command is killed (whole process group) a few seconds before it. */
  timeoutMs?: number;
  input?:     string | Buffer;
  /**
   * Flock(s) held for the command's whole life. For `script` they are taken
   * inside the container, so they last exactly as long as the git/yarn
   * process, never just as long as the `docker exec` client. Several locks
   * are taken outermost first, all with the same mode and wait.
   */
  lock?:      ContainerLock | ContainerLock[];
  /** Run as container root (only for one-time volume ownership fixes). */
  asRoot?:    boolean;
}

/**
 * Runs a `sh -c` script inside a workspace container through the guest
 * channel. Arguments are passed positionally (`$1`, `$2`, ...) and never
 * interpolated into the script text, so branch names and paths cannot inject.
 *
 * Every container script runs under `timeout -k` inside the container,
 * shorter than the host timeout: a host timeout or a Sulla crash can never
 * leave a git or yarn process running (and holding a workspace lock).
 */
export class WorkspaceContainerShell {
  constructor(
    private readonly guest: WorkspaceGuestCommands,
    private readonly locks: GuestWorkspaceLock = new GuestWorkspaceLock(),
    private readonly deadline: ContainerCommandDeadline = new ContainerCommandDeadline(),
  ) {}

  async script(container: string, label: string, script: string, args: string[], options: ContainerScriptOptions = {}): Promise<string> {
    return this.containerRun(container, label, ['sh', '-c', script, label, ...args], options);
  }

  /**
   * Runs `command` (argv) in the container, bounded by the in-container
   * deadline and holding `options.lock` inside the container.
   */
  async containerRun(container: string, label: string, command: string[], options: ContainerScriptOptions = {}): Promise<string> {
    const hostTimeoutMs = options.timeoutMs ?? DEFAULT_GUEST_TIMEOUT_MS;
    const seconds = this.deadline.seconds(hostTimeoutMs);
    const locks = this.lockList(options);
    // A lock wait never outlasts the deadline, so a busy lock reports as a lock timeout.
    const waitSeconds = Math.min(locks[0]?.waitSeconds ?? 0, Math.max(0, seconds - 1));
    const inner = locks.length ? this.locks.wrapAll(locks.map(lock => lock.path), locks[0].mode, waitSeconds, command) : command;
    const exec = ['docker', 'exec', ...(options.input !== undefined ? ['--interactive'] : []),
      ...(options.asRoot ? ['--user', '0:0'] : []),
      ...(options.cwd ? ['--workdir', options.cwd] : []),
      container, ...this.deadline.wrap(inner, hostTimeoutMs)];
    try {
      return await this.guest.run(exec, options.input, hostTimeoutMs);
    } catch (error) {
      const lockError = locks.length ? this.locks.translate(error, locks[locks.length - 1].path, waitSeconds) : error;
      throw this.locks.translateDeadline(lockError, label, seconds);
    }
  }

  /** Seconds a container command may run for this host timeout (the in-container deadline). */
  deadlineSeconds(timeoutMs: number = DEFAULT_GUEST_TIMEOUT_MS): number {
    return this.deadline.seconds(timeoutMs);
  }

  /** A script that runs on the guest itself (docker CLI, flock, df), not in a container. */
  async guestScript(label: string, script: string, args: string[], options: Omit<ContainerScriptOptions, 'cwd' | 'asRoot'> = {}): Promise<string> {
    const command = ['sh', '-c', script, label, ...args];
    const locks = this.lockList(options);
    const wrapped = locks.length ? this.locks.wrapAll(locks.map(lock => lock.path), locks[0].mode, locks[0].waitSeconds, command) : command;
    try {
      return await this.guest.run(wrapped, options.input, options.timeoutMs);
    } catch (error) {
      throw locks.length ? this.locks.translate(error, locks[locks.length - 1].path, locks[0].waitSeconds) : error;
    }
  }

  private lockList(options: ContainerScriptOptions): ContainerLock[] {
    if (!options.lock) return [];
    return Array.isArray(options.lock) ? options.lock : [options.lock];
  }
}

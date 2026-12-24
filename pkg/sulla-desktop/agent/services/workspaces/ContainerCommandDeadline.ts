// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** `runGuest`'s own default when a caller passes no timeout. */
export const DEFAULT_GUEST_TIMEOUT_MS = 30_000;
/** GNU/busybox `timeout` exit code when the deadline expired. */
export const DEADLINE_EXIT = 124;

export interface ContainerCommandDeadlineOptions {
  /** Seconds between TERM and KILL. */
  killAfterSeconds?: number;
  /** Seconds the in-container deadline (plus kill grace) ends before the host gives up. */
  marginSeconds?:    number;
}

/**
 * Bounds a command that runs inside a container, from inside the container.
 *
 * Killing the `docker exec` client (host timeout, Sulla crash, lost exec
 * channel) does not kill the process it started. `timeout -k` inside the
 * container does: it signals the whole process group (yarn and its children
 * included), and it fires before the host timeout, so whatever holds a
 * workspace lock is gone by the time the host reports failure.
 */
export class ContainerCommandDeadline {
  private readonly killAfterSeconds: number;
  private readonly marginSeconds: number;

  constructor(options: ContainerCommandDeadlineOptions = {}) {
    this.killAfterSeconds = options.killAfterSeconds ?? 5;
    this.marginSeconds = options.marginSeconds ?? 5;
  }

  /** Seconds the command may run inside the container for a given host timeout. */
  seconds(hostTimeoutMs: number = DEFAULT_GUEST_TIMEOUT_MS): number {
    return Math.max(1, Math.floor(hostTimeoutMs / 1000) - this.killAfterSeconds - this.marginSeconds);
  }

  /** `timeout -k <grace> <secs> <args...>` (short flags: GNU coreutils and busybox both accept them). */
  wrap(args: string[], hostTimeoutMs: number = DEFAULT_GUEST_TIMEOUT_MS): string[] {
    return ['timeout', '-k', String(this.killAfterSeconds), String(this.seconds(hostTimeoutMs)), ...args];
  }
}

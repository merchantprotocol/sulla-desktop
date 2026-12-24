// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFile } from 'node:child_process';

import type { GuestRuntimeIdentity } from '../../pkg/sulla-desktop/agent/services/GuestRuntimeTransport';
import type { GuestIdentityProvider, WorkspaceGuestCommands } from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceTypes';

const OUTPUT_LIMIT = 16 * 1024 * 1024;

/** A command that exited non-zero (or timed out). Carries stderr so callers can explain it. */
export class LocalCommandError extends Error {
  constructor(readonly args: string[], readonly code: number | string | null, readonly stderr: string) {
    super(`Command failed (${ code ?? 'signal' }): ${ args.slice(0, 3).join(' ') }${ stderr ? `: ${ stderr.trim().slice(-400) }` : '' }`);
  }
}

/**
 * The harness runs inside the Sulla VM, so "a guest command" is just a local
 * process: this adapter gives the real S1 classes the same
 * `WorkspaceGuestCommands` port the app's `sulla-runtime exec --` adapter
 * fills. Commands run as the harness user (root in the VM, like runGuest).
 */
export class LocalGuestCommands implements WorkspaceGuestCommands, GuestIdentityProvider {
  constructor(private readonly identityOverride: GuestRuntimeIdentity | null = null, private readonly defaultTimeoutMs = 30_000) {}

  run(args: string[], input?: string | Buffer, timeoutMs?: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile(args[0], args.slice(1), {
        timeout: timeoutMs ?? this.defaultTimeoutMs, maxBuffer: OUTPUT_LIMIT, encoding: 'utf8', env: { ...process.env, TERM: 'dumb' },
      }, (error, stdout, stderr) => {
        if (error) reject(new LocalCommandError(args, (error as NodeJS.ErrnoException & { code?: number | string }).code ?? null, String(stderr)));
        else resolve(String(stdout));
      });
      if (input !== undefined) child.stdin?.end(input);
      else child.stdin?.end();
    });
  }

  /**
   * The workspace user. The app resolves the runtime login user; inside the
   * VM the same identity owns the runtime's conversations dir, which the app
   * creates for that user. `--uid/--gid` override it.
   */
  async identity(): Promise<GuestRuntimeIdentity> {
    if (this.identityOverride) return this.identityOverride;
    const output = await this.run(['stat', '-c', '%u %g', '/mnt/data/sulla/runtime/conversations']);
    const [uid, gid] = output.trim().split(/\s+/).map(Number);
    if (![uid, gid].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('Could not resolve the workspace uid/gid; pass --uid and --gid');
    return { uid, gid };
  }
}

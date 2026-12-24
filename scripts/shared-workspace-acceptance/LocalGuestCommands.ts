// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFile } from 'node:child_process';

import type { GuestRuntimeIdentity } from '../../pkg/sulla-desktop/agent/services/GuestRuntimeTransport';
import type { GuestIdentityProvider, WorkspaceGuestCommands } from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceTypes';

const OUTPUT_LIMIT = 16 * 1024 * 1024;

/**
 * A command that exited non-zero (or timed out). `exitCode` has the same name
 * the app's GuestCommandRunner failure uses, so GuestWorkspaceLock.translate
 * still maps `flock -E 75` to WorkspaceLockTimeoutError.
 */
export class LocalCommandError extends Error {
  constructor(readonly args: string[], readonly exitCode: number | null, readonly stderr: string) {
    super(`Command failed (${ exitCode ?? 'killed/timeout' }): ${ args.slice(0, 3).join(' ') }${ stderr ? `: ${ stderr.trim().slice(-400) }` : '' }`);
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
        timeout: timeoutMs ?? this.defaultTimeoutMs, killSignal: 'SIGKILL', maxBuffer: OUTPUT_LIMIT, encoding: 'utf8', env: { ...process.env, TERM: 'dumb' },
      }, (error, stdout, stderr) => {
        if (!error) {
          // Trimmed exactly like the app's GuestCommandRunner, so the S1 classes parse the same output.
          resolve(String(stdout).trim());
          return;
        }
        const code = (error as { code?: unknown }).code;
        if (typeof code === 'string') reject(error);
        else reject(new LocalCommandError(args, typeof code === 'number' ? code : null, String(stderr)));
      });
      child.stdin?.on('error', () => { /* child exited before reading input */ });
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

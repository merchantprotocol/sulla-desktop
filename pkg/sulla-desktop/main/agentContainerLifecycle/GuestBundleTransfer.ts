// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as childProcess from 'node:child_process';
import { createWriteStream } from 'node:fs';

import type { AgentWorkspaceBundleTransferPort } from './AgentWorkspaceBundleArchive';

/**
 * Streams a staged bundle out of the VM (`<runtime> exec -- cat <file>`) into a
 * new Mac file. Only files under the bundle staging root are readable.
 */
export class GuestBundleTransfer implements AgentWorkspaceBundleTransferPort {
  constructor(
    private readonly runtimeBinary: () => string,
    private readonly stagingRoot: string,
    private readonly spawn: typeof childProcess.spawn = childProcess.spawn,
  ) {}

  copyToHost(guestPath: string, hostPath: string, timeoutMs: number): Promise<void> {
    if (!guestPath.startsWith(`${ this.stagingRoot }/`) || guestPath.includes('..')) {
      return Promise.reject(new Error('bundle path is outside the staging root'));
    }

    return new Promise((resolve, reject) => {
      const output = createWriteStream(hostPath, { flags: 'wx', mode: 0o600 });
      const child = this.spawn(this.runtimeBinary(), ['exec', '--', 'cat', '--', guestPath], {
        env:   { ...process.env, TERM: 'dumb' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let settled = false;
      let stderr = '';
      let exitCode: number | null = null;
      let flushed = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (child.exitCode === null) child.kill('SIGKILL');
        output.destroy();
        reject(error);
      };
      const finish = () => {
        if (settled || exitCode === null || !flushed) return;
        if (exitCode !== 0) {
          fail(new Error(`bundle copy exited ${ exitCode }: ${ stderr.trim().slice(-500) }`));
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => fail(new Error('bundle copy timed out')), timeoutMs);
      timer.unref();
      child.stderr?.on('data', chunk => { stderr = `${ stderr }${ String(chunk) }`.slice(-4_096) });
      child.once('error', error => fail(error));
      output.once('error', error => fail(error));
      output.once('finish', () => { flushed = true; finish() });
      child.once('close', code => { exitCode = code ?? 1; finish() });
      child.stdout?.pipe(output);
    });
  }
}

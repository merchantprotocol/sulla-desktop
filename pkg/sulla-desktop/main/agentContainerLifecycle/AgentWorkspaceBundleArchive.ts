// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

import {
  AGENT_WORKSPACE_BUNDLE_MAX_BYTES,
  type AgentWorkspaceBundleArchivePort,
  type AgentWorkspaceStagedBundle,
} from './AgentWorkspaceSaveTypes';

/** Copies one file out of the VM onto the Mac; rejects on any transfer error or timeout. */
export interface AgentWorkspaceBundleTransferPort {
  copyToHost(guestPath: string, hostPath: string, timeoutMs: number): Promise<void>;
}

/**
 * Moves a staged, already `git bundle verify`-ed bundle into
 * `<records>/<hash>/<file>.bundle` on the Mac: copy to a temp file, prove the
 * bytes and sha256 match what the VM measured, then rename into place. Any
 * mismatch rejects and leaves no partial file, so the caller keeps the container.
 */
export class AgentWorkspaceBundleArchive implements AgentWorkspaceBundleArchivePort {
  static readonly DEFAULT_TIMEOUT_MS = 10 * 60_000;
  private static readonly HASH_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
  private static readonly FILE_PATTERN = /^[A-Za-z0-9._-]{1,120}\.bundle$/;

  constructor(
    private readonly recordDirectory: string,
    private readonly transfer: AgentWorkspaceBundleTransferPort,
    private readonly maxBytes = AGENT_WORKSPACE_BUNDLE_MAX_BYTES,
    private readonly timeoutMs = AgentWorkspaceBundleArchive.DEFAULT_TIMEOUT_MS,
  ) {}

  async archive(persistenceHash: string, staged: AgentWorkspaceStagedBundle): Promise<string> {
    if (!AgentWorkspaceBundleArchive.HASH_PATTERN.test(persistenceHash)) throw new Error('Invalid persistence hash');
    const file = path.posix.basename(staged.guestPath);
    if (!AgentWorkspaceBundleArchive.FILE_PATTERN.test(file)) throw new Error(`Refusing bundle file name ${ file }`);
    if (!Number.isSafeInteger(staged.bytes) || staged.bytes <= 0 || staged.bytes > this.maxBytes) {
      throw new Error(`bundle is ${ staged.bytes } bytes; the cap is ${ this.maxBytes }`);
    }
    const directory = path.join(this.recordDirectory, persistenceHash);
    const target = path.join(directory, file);
    const temporary = `${ target }.${ process.pid }.${ Date.now() }.tmp`;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await this.transfer.copyToHost(staged.guestPath, temporary, this.timeoutMs);
      const { size } = await stat(temporary);
      if (size !== staged.bytes) throw new Error(`bundle copy is ${ size } bytes, expected ${ staged.bytes }`);
      const sha256 = await this.sha256(temporary);
      if (sha256 !== staged.sha256) throw new Error('bundle copy sha256 does not match the verified bundle');
      await rename(temporary, target);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }

    return target;
  }

  private sha256(file: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = createHash('sha256');
      createReadStream(file)
        .on('data', chunk => hash.update(chunk))
        .once('error', reject)
        .once('end', () => resolve(hash.digest('hex')));
    });
  }
}

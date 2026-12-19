// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'crypto';
import fs from 'fs';

/** Guest operations the installer needs; the runtime backend adapts its `sulla-runtime` commands. */
export interface GuestSullaCliPort {
  /** Run a command as root in the guest; rejects on a non-zero exit. */
  exec(...command: string[]): Promise<void>;
  /** Copy a host file to a guest path; rejects on failure. */
  copyIn(hostPath: string, guestPath: string): Promise<void>;
}

export interface GuestSullaCliLogger {
  log(line: string): void;
  error(line: string, error?: unknown): void;
}

export interface GuestSullaCliInstallerOptions {
  /** Host path of the bundled POSIX `sulla` script. */
  sourcePath: string;
  guest: GuestSullaCliPort;
  logger?: GuestSullaCliLogger;
  /** Guest destination; defaults to {@link GuestSullaCliInstaller.TARGET_PATH}. */
  targetPath?: string;
  /** Upper bound on the whole install; defaults to {@link GuestSullaCliInstaller.TIMEOUT_MS}. */
  timeoutMs?: number;
}

/**
 * Installs the bundled `sulla` CLI into the guest on every boot.
 *
 * Best effort by contract: the install is bounded by a timeout, never throws,
 * and only logs on failure, so a missing resource, copy error or full guest
 * disk cannot abort Desktop start. The copy is atomic: the script is written
 * to a temp file in the target directory, made executable, then renamed over
 * the target, so a concurrent caller never runs a half-written CLI.
 */
export class GuestSullaCliInstaller {
  static readonly TARGET_PATH = '/usr/local/bin/sulla';
  static readonly TIMEOUT_MS = 30_000;

  private readonly targetPath: string;
  private readonly timeoutMs: number;
  private readonly logger: GuestSullaCliLogger;

  constructor(private readonly options: GuestSullaCliInstallerOptions) {
    this.targetPath = options.targetPath ?? GuestSullaCliInstaller.TARGET_PATH;
    this.timeoutMs = options.timeoutMs ?? GuestSullaCliInstaller.TIMEOUT_MS;
    this.logger = options.logger ?? {
      log:   line => console.log(line),
      error: (line, error) => console.error(line, error ?? ''),
    };
  }

  /** Resolves `true` when the CLI was installed, `false` on any failure or timeout. Never rejects. */
  async installBestEffort(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ this.timeoutMs }ms`)), this.timeoutMs);
    });

    const installPromise = this.install();
    installPromise.catch(() => undefined);

    try {
      await Promise.race([installPromise, timeout]);
      this.logger.log(`[sulla-runtime] installed ${ this.targetPath }`);

      return true;
    } catch (error) {
      this.logger.error(`[sulla-runtime] could not install ${ this.targetPath } (continuing startup):`, error);

      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private async install(): Promise<void> {
    await fs.promises.access(this.options.sourcePath, fs.constants.R_OK);

    const directory = this.targetPath.slice(0, this.targetPath.lastIndexOf('/')) || '/';
    const tempPath = `${ directory }/.sulla.${ crypto.randomBytes(6).toString('hex') }.tmp`;
    const { guest } = this.options;

    await guest.exec('mkdir', '-p', directory);
    try {
      await guest.copyIn(this.options.sourcePath, tempPath);
      await guest.exec('chmod', '0755', tempPath);
      await guest.exec('mv', '-f', tempPath, this.targetPath);
    } catch (error) {
      await guest.exec('rm', '-f', tempPath).catch(() => undefined);
      throw error;
    }
  }
}

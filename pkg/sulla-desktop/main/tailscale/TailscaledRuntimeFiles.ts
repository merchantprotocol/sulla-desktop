// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface TailscaledProcessRecord {
  pid: number;
  socketPath: string;
}

export interface TailscaledRuntimeFilesDeps {
  makeDirectory?: (candidate: string) => Promise<void>;
  setDirectoryMode?: (candidate: string, mode: number) => Promise<void>;
  removePath?: (candidate: string) => Promise<void>;
  makeTemporaryDirectory?: (prefix: string) => Promise<string>;
  readText?: (candidate: string) => Promise<string>;
  writeText?: (candidate: string, content: string) => Promise<void>;
  renamePath?: (source: string, destination: string) => Promise<void>;
  readOwnerId?: (candidate: string) => Promise<number | undefined>;
  currentUserId?: () => number | undefined;
  temporaryDirectory?: () => string;
}

/** Owns the private state/log directories, PID record, and short LocalAPI socket path. */
export class TailscaledRuntimeFiles {
  readonly stateDirectory: string;
  readonly logsDirectory: string;
  readonly pidFilePath: string;

  private readonly preferredSocketDirectory: string;
  private readonly preferredSocketPath: string;
  private readonly makeDirectory: (candidate: string) => Promise<void>;
  private readonly setDirectoryMode: (candidate: string, mode: number) => Promise<void>;
  private readonly removePath: (candidate: string) => Promise<void>;
  private readonly makeTemporaryDirectory: (prefix: string) => Promise<string>;
  private readonly readText: (candidate: string) => Promise<string>;
  private readonly writeText: (candidate: string, content: string) => Promise<void>;
  private readonly renamePath: (source: string, destination: string) => Promise<void>;
  private readonly readOwnerId: (candidate: string) => Promise<number | undefined>;
  private readonly currentUserId: () => number | undefined;
  private readonly temporaryDirectory: () => string;
  private activeSocketDirectory: string | null = null;
  private activeSocketPath: string | null = null;
  private activeSocketIsTemporary = false;
  private malformedPidFileLogged = false;

  constructor(userDataPath: string, deps: TailscaledRuntimeFilesDeps = {}) {
    this.stateDirectory = path.join(userDataPath, 'tailscale');
    this.logsDirectory = path.join(this.stateDirectory, 'logs');
    this.pidFilePath = path.join(this.stateDirectory, 'tailscaled.pid');
    const resolvedUserDataPath = path.resolve(userDataPath);
    const userDataHash = crypto.createHash('sha256').update(resolvedUserDataPath).digest('hex').slice(0, 8);
    this.preferredSocketDirectory = path.join(path.dirname(resolvedUserDataPath), `sulla-ts-${ userDataHash }`);
    this.preferredSocketPath = path.join(this.preferredSocketDirectory, 's.sock');
    this.makeDirectory = deps.makeDirectory ?? (async(candidate) => { await fs.mkdir(candidate, { recursive: true, mode: 0o700 }) });
    this.setDirectoryMode = deps.setDirectoryMode ?? ((candidate, mode) => fs.chmod(candidate, mode));
    this.removePath = deps.removePath ?? (candidate => fs.rm(candidate, { force: true, recursive: true }));
    this.makeTemporaryDirectory = deps.makeTemporaryDirectory ?? (prefix => fs.mkdtemp(prefix));
    this.readText = deps.readText ?? (candidate => fs.readFile(candidate, 'utf8'));
    this.writeText = deps.writeText ?? (async(candidate, content) => {
      await fs.writeFile(candidate, content, { mode: 0o600 });
      await fs.chmod(candidate, 0o600);
    });
    this.renamePath = deps.renamePath ?? ((source, destination) => fs.rename(source, destination));
    this.readOwnerId = deps.readOwnerId ?? (async(candidate) => {
      const details = await fs.lstat(candidate);
      if (!details.isDirectory() || details.isSymbolicLink()) throw new Error(`Tailscale runtime path is not a directory: ${ candidate }`);
      return details.uid;
    });
    this.currentUserId = deps.currentUserId ?? (() => typeof process.getuid === 'function' ? process.getuid() : undefined);
    this.temporaryDirectory = deps.temporaryDirectory ?? os.tmpdir;
  }

  get socketPath(): string {
    return this.activeSocketPath ?? this.preferredSocketPath;
  }

  async ensureDirectories(): Promise<void> {
    await this.ensurePrivateDirectory(this.stateDirectory);
    await this.ensurePrivateDirectory(this.logsDirectory);
    await this.migrateLegacyTailscaleProfile();
  }

  private async migrateLegacyTailscaleProfile(): Promise<void> {
    // Upgrades from legacy builds may carry a controlplane.tailscale.com profile in tailscaled.state.
    const markerPath = path.join(this.stateDirectory, '.sulla-net-v1');
    try {
      await fs.lstat(markerPath);
      return;
    } catch { /* marker not yet recorded */ }

    const legacyStatePath = path.join(this.stateDirectory, 'tailscaled.state');
    try {
      const details = await fs.lstat(legacyStatePath);
      if (details.isFile() || details.isSymbolicLink()) {
        await this.renamePath(legacyStatePath, `${ legacyStatePath }.legacy-backup`);
      }
      await this.writeText(markerPath, '1\n');
    } catch { /* fresh state directory with no legacy tailscaled.state */ }
  }

  async readProcessRecord(): Promise<TailscaledProcessRecord | null> {
    let content: string;
    try {
      content = await this.readText(this.pidFilePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.malformedPidFileLogged = false;
        return null;
      }
      throw error;
    }
    let record: unknown;
    try {
      record = JSON.parse(content);
    } catch (error) {
      await this.discardMalformedProcessRecord(error);
      return null;
    }
    if (!record || typeof record !== 'object') {
      await this.discardMalformedProcessRecord();
      return null;
    }
    const candidate = record as Partial<TailscaledProcessRecord>;
    if (!Number.isSafeInteger(candidate.pid) || (candidate.pid ?? 0) < 1 || typeof candidate.socketPath !== 'string') {
      await this.discardMalformedProcessRecord();
      return null;
    }
    this.malformedPidFileLogged = false;
    return { pid: candidate.pid!, socketPath: candidate.socketPath };
  }

  async writeProcessRecord(pid: number): Promise<void> {
    const temporaryPath = `${ this.pidFilePath }.${ process.pid }.${ crypto.randomBytes(6).toString('hex') }.tmp`;
    try {
      await this.writeText(temporaryPath, JSON.stringify({ pid, socketPath: this.socketPath }));
      await this.renamePath(temporaryPath, this.pidFilePath);
    } catch (error) {
      await this.removePath(temporaryPath).catch(() => undefined);
      throw error;
    }
  }

  async clearProcessRecord(expectedPid?: number): Promise<void> {
    if (expectedPid !== undefined) {
      const record = await this.readProcessRecord();
      if (record && record.pid !== expectedPid) return;
    }
    await this.removePath(this.pidFilePath);
  }

  async prepareSocketPath(previousRecord: TailscaledProcessRecord | null): Promise<void> {
    if (this.activeSocketDirectory && this.activeSocketPath) {
      await this.ensurePrivateDirectory(this.activeSocketDirectory);
      await this.removePath(this.activeSocketPath);
      this.assertShortSocketPath(this.activeSocketPath);
      return;
    }
    if (previousRecord) await this.removeRecordedSocket(previousRecord.socketPath);

    let socketDirectory = this.preferredSocketDirectory;
    let temporary = false;
    if (Buffer.byteLength(path.join(socketDirectory, 's.sock')) >= 104) {
      socketDirectory = await this.makeTemporaryDirectory(path.join(this.temporaryDirectory(), 'sulla-ts-'));
      temporary = true;
    }
    try {
      await this.ensurePrivateDirectory(socketDirectory);
      const socketPath = path.join(socketDirectory, 's.sock');
      this.assertShortSocketPath(socketPath);
      await this.removePath(socketPath);
      this.activeSocketDirectory = socketDirectory;
      this.activeSocketPath = socketPath;
      this.activeSocketIsTemporary = temporary;
    } catch (error) {
      if (temporary) await this.removePath(socketDirectory).catch(() => undefined);
      throw error;
    }
  }

  async removeRecordedSocket(socketPath: string): Promise<void> {
    const resolved = path.resolve(socketPath);
    if (resolved === path.resolve(this.preferredSocketPath)) {
      await this.removePath(resolved);
      return;
    }
    const temporaryRoot = `${ path.resolve(this.temporaryDirectory()) }${ path.sep }`;
    const socketDirectory = path.dirname(resolved);
    if (resolved !== path.join(socketDirectory, 's.sock')
      || !socketDirectory.startsWith(temporaryRoot)
      || !path.basename(socketDirectory).startsWith('sulla-ts-')) return;
    await this.removePath(resolved);
    await this.removePath(socketDirectory);
  }

  ownsSocketPath(socketPath: string): boolean {
    return this.activeSocketPath === path.resolve(socketPath);
  }

  async releaseSocketPath(): Promise<void> {
    await this.removePath(this.activeSocketPath ?? this.preferredSocketPath);
    if (this.activeSocketIsTemporary && this.activeSocketDirectory) await this.removePath(this.activeSocketDirectory);
    this.activeSocketDirectory = null;
    this.activeSocketPath = null;
    this.activeSocketIsTemporary = false;
  }

  async clearLogs(): Promise<void> {
    await this.removePath(this.logsDirectory);
  }

  async clearState(): Promise<void> {
    await this.releaseSocketPath();
    await this.removePath(this.stateDirectory);
  }

  private async ensurePrivateDirectory(candidate: string): Promise<void> {
    await this.makeDirectory(candidate);
    const ownerId = await this.readOwnerId(candidate);
    const currentUserId = this.currentUserId();
    if (ownerId !== undefined && currentUserId !== undefined && ownerId !== currentUserId) {
      throw new Error(`Tailscale runtime directory is not owned by the current user: ${ candidate }`);
    }
    await this.setDirectoryMode(candidate, 0o700);
  }

  private assertShortSocketPath(candidate: string): void {
    if (Buffer.byteLength(candidate) >= 104) throw new Error('Tailscale LocalAPI socket path exceeds the macOS limit');
  }

  private async discardMalformedProcessRecord(cause?: unknown): Promise<void> {
    if (!this.malformedPidFileLogged) {
      console.warn('[Tailscale] Removing malformed tailscaled PID file and treating it as stale.', cause instanceof Error ? cause.message : '');
      this.malformedPidFileLogged = true;
    }
    await this.removePath(this.pidFilePath);
  }
}

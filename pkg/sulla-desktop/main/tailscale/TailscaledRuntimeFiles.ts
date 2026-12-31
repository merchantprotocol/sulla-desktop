// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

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
  private readonly readOwnerId: (candidate: string) => Promise<number | undefined>;
  private readonly currentUserId: () => number | undefined;
  private readonly temporaryDirectory: () => string;
  private activeSocketDirectory: string | null = null;
  private activeSocketPath: string | null = null;
  private activeSocketIsTemporary = false;

  constructor(userDataPath: string, deps: TailscaledRuntimeFilesDeps = {}) {
    this.stateDirectory = path.join(userDataPath, 'tailscale');
    this.logsDirectory = path.join(this.stateDirectory, 'logs');
    this.pidFilePath = path.join(this.stateDirectory, 'tailscaled.pid');
    this.preferredSocketDirectory = path.join(path.dirname(userDataPath), 'ts', 's');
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
  }

  async readProcessRecord(): Promise<TailscaledProcessRecord | null> {
    let content: string;
    try {
      content = await this.readText(this.pidFilePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    let record: unknown;
    try {
      record = JSON.parse(content);
    } catch (error) {
      throw new Error('The bundled Tailscale PID file is malformed', { cause: error });
    }
    if (!record || typeof record !== 'object') throw new Error('The bundled Tailscale PID file is malformed');
    const candidate = record as Partial<TailscaledProcessRecord>;
    if (!Number.isSafeInteger(candidate.pid) || (candidate.pid ?? 0) < 1 || typeof candidate.socketPath !== 'string') {
      throw new Error('The bundled Tailscale PID file is malformed');
    }
    return { pid: candidate.pid!, socketPath: candidate.socketPath };
  }

  async writeProcessRecord(pid: number): Promise<void> {
    await this.writeText(this.pidFilePath, JSON.stringify({ pid, socketPath: this.socketPath }));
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
}

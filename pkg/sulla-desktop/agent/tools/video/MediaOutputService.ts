// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import path from 'node:path/posix';
import { ContainerMediaFileSystem, type MediaDirectoryEntry, type MediaFileIdentity, type MediaFileInfo } from './ContainerMediaFileSystem';
import { VideoContainerExecutionError } from './MediaCommandRunner';

export class MediaOutputService {
  constructor(
    private readonly fileSystem = new ContainerMediaFileSystem(),
    private readonly workingDirectory?: string,
  ) {}

  async validateInput(input: unknown, label = 'input'): Promise<string> {
    const file = typeof input === 'string' ? input.trim() : '';
    if (!file) throw new Error(`${ label } path is required`);
    const resolved = await this.resolvePath(file);
    if (resolved.split(path.sep).includes('.in-progress') || await this.fileSystem.hasRecordingManifest(resolved)) {
      throw new Error(`Capture session is still recording; refusing to open or process ${ resolved }.`);
    }
    try {
      await this.fileSystem.access(resolved);
      const info = await this.fileSystem.stat(resolved);
      if (!info.isFile) throw new Error(`${ label } is not a regular file: ${ resolved }`);
      return resolved;
    } catch (error) {
      if (error instanceof VideoContainerExecutionError) throw error;
      if (error instanceof Error && error.message.includes('not a regular file')) throw error;
      throw new Error(`${ label } file is missing or unreadable: ${ resolved }`);
    }
  }

  async allocate(tool: string, extension: string, requested?: string, inputPaths: string[] = [], multiplier = 2): Promise<string> {
    let output = requested?.trim();
    if (!output) {
      const cwd = this.workingDirectory || await this.fileSystem.cwd();
      output = path.join(cwd, 'video-out', `${ tool }-${ new Date().toISOString().replace(/[:.]/g, '-') }-${ randomUUID().slice(0, 6) }.${ extension }`);
    }
    output = await this.resolvePath(output);
    const resolvedInputs = await Promise.all(inputPaths.map(input => this.resolvePath(input)));
    if (resolvedInputs.includes(output)) throw new Error(`output must not overwrite an input file: ${ output }`);
    await this.fileSystem.mkdir(path.dirname(output));
    try {
      await this.fileSystem.stat(output);
      throw new Error(`output already exists; choose a new path: ${ output }`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const inputBytes = await this.inputBytes(resolvedInputs);
    await this.requireFree(path.dirname(output), Math.ceil(inputBytes * multiplier), output);
    return output;
  }

  /** Fails with a disk-full error unless the directory has room for `bytes` (at least 64 MiB). */
  async requireFree(directory: string, bytes: number, output: string): Promise<void> {
    const reserveBytes = Math.max(64 * 1024 * 1024, Math.ceil(bytes));
    try {
      const free = await this.fileSystem.statfs(directory);
      const available = Number(free.bavail) * Number(free.bsize);
      if (available < reserveBytes) throw new Error(`disk full at ${ output } (need about ${ reserveBytes } bytes; ${ available } available)`);
    } catch (error) {
      if (error instanceof VideoContainerExecutionError) throw error;
      if (error instanceof Error && error.message.startsWith('disk full at ')) throw error;
      throw new Error(`Could not check free disk space at ${ output }: ${ error instanceof Error ? error.message : String(error) }`);
    }
  }

  /** Refuses to proceed when any sidecar path already exists, so a tool never overwrites (or later cleans up) a file it did not create. */
  async refuseExisting(paths: string[]): Promise<void> {
    for (const file of paths) {
      const exists = await this.fileSystem.access(file).then(() => true, () => false);
      if (exists) throw new Error(`output already exists: ${ file }; choose a different output path`);
    }
  }

  async cleanup(paths: string[]): Promise<void> {
    await Promise.all(paths.map(file => this.fileSystem.remove([file]).catch(() => undefined)));
  }

  rename(source: string, destination: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<void> {
    return this.fileSystem.rename(source, destination, options);
  }

  publish(source: string, destination: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<MediaFileIdentity> {
    return this.fileSystem.publish(source, destination, options);
  }

  cleanupPublished(filePath: string, identity: MediaFileIdentity): Promise<boolean> {
    return this.fileSystem.removeIfMatches(filePath, identity).catch(() => false);
  }

  acquireLock(lockPath: string, token: string, staleAfterMs: number, options?: { timeoutMs?: number }): Promise<boolean> {
    return this.fileSystem.acquireLock(lockPath, token, staleAfterMs, options);
  }

  refreshLock(lockPath: string, token: string, options?: { timeoutMs?: number }): Promise<boolean> {
    return this.fileSystem.refreshLock(lockPath, token, options);
  }

  releaseLock(lockPath: string, token: string, options?: { timeoutMs?: number }): Promise<void> {
    return this.fileSystem.releaseLock(lockPath, token, options);
  }

  async inputBytes(paths: string[]): Promise<number> {
    let size = 0;
    for (const file of paths) {
      try { size += (await this.fileSystem.stat(file)).size; } catch (error) {
        if (error instanceof VideoContainerExecutionError) throw error;
        // Validation reports unreadable inputs with the user-facing path.
      }
    }
    return size;
  }

  resolvePath(filePath: string): Promise<string> { return this.fileSystem.resolve(filePath); }
  cwd(): Promise<string> { return this.workingDirectory ? Promise.resolve(this.workingDirectory) : this.fileSystem.cwd(); }
  access(filePath: string): Promise<void> { return this.fileSystem.access(filePath); }
  exists(filePath: string): Promise<boolean> { return this.fileSystem.exists(filePath); }
  stat(filePath: string): Promise<MediaFileInfo> { return this.fileSystem.stat(filePath); }
  statfs(directory: string): Promise<{ bavail: number; bsize: number }> { return this.fileSystem.statfs(directory); }
  mkdir(directory: string): Promise<void> { return this.fileSystem.mkdir(directory); }
  readFile(filePath: string): Promise<string> { return this.fileSystem.readFile(filePath); }
  writeFile(filePath: string, content: string): Promise<void> { return this.fileSystem.writeFile(filePath, content); }
  readdir(directory: string): Promise<MediaDirectoryEntry[]> { return this.fileSystem.readdir(directory); }
  wavDuration(filePath: string): Promise<number> { return this.fileSystem.wavDuration(filePath); }
  hasFaststart(filePath: string): Promise<boolean> { return this.fileSystem.hasFaststart(filePath); }
  environment(name: string): Promise<string | null> { return this.fileSystem.environment(name); }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, readFile, rm, stat, statfs } from 'node:fs/promises';
import path from 'node:path';

export class MediaOutputService {
  constructor(private readonly cwd: string = process.cwd()) {}

  async validateInput(input: unknown, label = 'input', allowInProgress = false): Promise<string> {
    const file = typeof input === 'string' ? input.trim() : '';
    if (!file) throw new Error(`${ label } path is required`);
    try {
      await access(file, constants.R_OK);
      const info = await stat(file);
      if (!info.isFile()) throw new Error(`${ label } is not a regular file: ${ file }`);
      const resolved = path.resolve(file);
      if (!allowInProgress && resolved.split(path.sep).includes('.in-progress')) {
        throw new Error(`Capture session is still recording; refusing to edit ${ resolved }. Set allowInProgress:true only if you intentionally accept an unfinished file.`);
      }
      if (!allowInProgress && await this.hasRecordingManifest(resolved)) {
        throw new Error(`Capture session is still recording; refusing to edit ${ resolved }. Set allowInProgress:true only if you intentionally accept an unfinished file.`);
      }
      return resolved;
    } catch (error) {
      if (error instanceof Error && (error.message.includes('not a regular file') || error.message.includes('still recording'))) throw error;
      throw new Error(`${ label } file is missing or unreadable: ${ file }`);
    }
  }

  async allocate(tool: string, extension: string, requested?: string, inputPaths: string[] = [], multiplier = 2): Promise<string> {
    let output = requested?.trim();
    if (!output) output = path.join(this.cwd, 'video-out', `${ tool }-${ new Date().toISOString().replace(/[:.]/g, '-') }-${ randomUUID().slice(0, 6) }.${ extension }`);
    output = path.resolve(output);
    if (inputPaths.some(input => path.resolve(input) === output)) throw new Error(`output must not overwrite an input file: ${ output }`);
    await mkdir(path.dirname(output), { recursive: true });
    try {
      await stat(output);
      throw new Error(`output already exists; choose a new path: ${ output }`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const inputBytes = await this.inputBytes(inputPaths);
    const reserveBytes = Math.max(64 * 1024 * 1024, Math.ceil(inputBytes * multiplier));
    try {
      const free = await statfs(path.dirname(output));
      const available = Number(free.bavail) * Number(free.bsize);
      if (available < reserveBytes) throw new Error(`disk full at ${ output } (need about ${ reserveBytes } bytes; ${ available } available)`);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('disk full at ')) throw error;
      throw new Error(`Could not check free disk space at ${ output }: ${ error instanceof Error ? error.message : String(error) }`);
    }
    return output;
  }

  async cleanup(paths: string[]): Promise<void> {
    await Promise.all(paths.map(file => rm(file, { force: true }).catch(() => undefined)));
  }

  async inputBytes(paths: string[]): Promise<number> {
    let size = 0;
    for (const file of paths) {
      try { size += (await stat(file)).size; } catch { /* validation reports missing inputs */ }
    }
    return size;
  }

  private async hasRecordingManifest(file: string): Promise<boolean> {
    let directory = path.dirname(file);
    for (let depth = 0; depth < 5; depth += 1) {
      try {
        const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
        if (manifest.status === 'recording') return true;
      } catch { /* No manifest at this level. */ }
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    return false;
  }
}

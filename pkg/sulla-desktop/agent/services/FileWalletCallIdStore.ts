// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import type { WalletCallIdSnapshot, WalletCallIdStore } from './WalletCallIdRegistry';

interface WalletCallIdFile {
  v:       1;
  threads: WalletCallIdSnapshot;
}

/**
 * Keeps wallet tool-call ids in one local JSON file (thread ids and call ids
 * only, never wallet data), so they are available at startup without
 * Postgres. Every save writes a temporary file and renames it over the old
 * one, so a crash leaves either the old or the new file, never a torn one.
 */
export class FileWalletCallIdStore implements WalletCallIdStore {
  constructor(private readonly filePath: string) {}

  loadSync(): WalletCallIdSnapshot {
    let text: string;
    try {
      text = fs.readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return this.parse(text);
  }

  async save(snapshot: WalletCallIdSnapshot): Promise<void> {
    const temporary = `${ this.filePath }.tmp`;
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    await fsp.writeFile(temporary, this.serialize(snapshot), 'utf8');
    await fsp.rename(temporary, this.filePath);
  }

  saveSync(snapshot: WalletCallIdSnapshot): void {
    // A different temporary name, so an async save still in flight cannot rename a half-written file.
    const temporary = `${ this.filePath }.exit.tmp`;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(temporary, this.serialize(snapshot), 'utf8');
    fs.renameSync(temporary, this.filePath);
  }

  private serialize(snapshot: WalletCallIdSnapshot): string {
    const file: WalletCallIdFile = { v: 1, threads: snapshot };
    return JSON.stringify(file);
  }

  private parse(text: string): WalletCallIdSnapshot {
    const parsed = JSON.parse(text) as Partial<WalletCallIdFile> | null;
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.threads)) {
      throw new TypeError('Unrecognized wallet call id file');
    }
    const snapshot: WalletCallIdSnapshot = [];
    for (const entry of parsed.threads) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) continue;
      const callIds = entry[1].filter((id): id is string => typeof id === 'string' && id.length > 0);
      if (callIds.length > 0) snapshot.push([entry[0], callIds]);
    }
    return snapshot;
  }
}

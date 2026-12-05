// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { PluginError } from './PluginErrors';

import type { PluginGrants } from '@pkg/shared/plugins/PluginHostIpc';
import type { PluginManifest } from '@pkg/shared/plugins/PluginManifest';

export interface PluginVersionRecord {
  manifest:    PluginManifest;
  /** PluginPackageTree hash taken right after install; re-checked at load. */
  treeHash:    string;
  permHash:    string;
  installedAt: string;
}

export interface PluginStateRecord {
  enabled:         boolean;
  activeVersion:   string;
  previousVersion: string | null;
  installedAt:     string;
  grants:          PluginGrants | null;
  integrityError:  string | null;
  versions:        Record<string, PluginVersionRecord>;
}

interface PluginStateFile {
  schema:  1;
  plugins: Record<string, PluginStateRecord>;
}

/**
 * Owns `<userData>/plugins/state.json`. Writes are atomic (temp file + rename). A corrupt file
 * is reported, never silently replaced, so grants and enabled flags can't be lost by accident.
 */
export class PluginStateRepository {
  constructor(private readonly filePath: string) {}

  async all(): Promise<Record<string, PluginStateRecord>> {
    return (await this.read()).plugins;
  }

  async get(id: string): Promise<PluginStateRecord | null> {
    return (await this.read()).plugins[id] ?? null;
  }

  async put(id: string, record: PluginStateRecord): Promise<void> {
    const state = await this.read();
    state.plugins[id] = record;
    await this.write(state);
  }

  async remove(id: string): Promise<boolean> {
    const state = await this.read();
    if (!Object.hasOwn(state.plugins, id)) return false;
    delete state.plugins[id];
    await this.write(state);
    return true;
  }

  private async read(): Promise<PluginStateFile> {
    let text: string;
    try { text = await fs.promises.readFile(this.filePath, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schema: 1, plugins: {} };
      throw error;
    }
    let parsed: PluginStateFile;
    try { parsed = JSON.parse(text) } catch {
      throw new PluginError('invalid_state', `Plugin state file is corrupt: ${ this.filePath }`);
    }
    if (parsed?.schema !== 1 || !parsed.plugins || typeof parsed.plugins !== 'object') {
      throw new PluginError('invalid_state', `Plugin state file has an unknown format: ${ this.filePath }`);
    }
    return parsed;
  }

  private async write(state: PluginStateFile): Promise<void> {
    await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
    const temp = `${ this.filePath }.${ process.pid }.${ Date.now() }.tmp`;
    await fs.promises.writeFile(temp, `${ JSON.stringify(state, null, 2) }\n`, { mode: 0o600 });
    await fs.promises.rename(temp, this.filePath);
  }
}

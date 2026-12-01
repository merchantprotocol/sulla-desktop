// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { PLUGIN_ID_PATTERN } from '@pkg/shared/plugins/PluginManifest';
import { PLUGIN_STORAGE_MAX_BYTES } from '@pkg/shared/plugins/PluginPermissions';

export type PluginStorageFailure = 'invalid_key' | 'invalid_value' | 'quota_exceeded';

export class PluginStorageError extends Error {
  constructor(readonly reason: PluginStorageFailure, message: string) {
    super(message);
    this.name = 'PluginStorageError';
  }
}

/**
 * Plugin-local key/value storage (`storage` permission). One JSON file per plugin at
 * `<pluginsRoot>/<id>/storage.json`, inside the plugin's own store folder, so uninstall removes it.
 * The whole serialized map is capped at 1 MB; a write that would exceed it is refused unchanged.
 * Writes per plugin are serialized and atomic (temp file + rename).
 */
export class PluginStorageRepository {
  static readonly FILE_NAME = 'storage.json';
  static readonly MAX_KEY_LENGTH = 256;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly pluginsRoot: string, private readonly maxBytes: number = PLUGIN_STORAGE_MAX_BYTES) {}

  async get(pluginId: string, key: unknown): Promise<unknown> {
    const name = this.key(key);
    const data = await this.read(pluginId);
    return Object.hasOwn(data, name) ? data[name] : null;
  }

  /** Sets a value; `undefined` removes the key. Returns the bytes used after the write. */
  set(pluginId: string, key: unknown, value: unknown): Promise<{ bytes: number }> {
    const name = this.key(key);
    const serialized = value === undefined ? undefined : this.serialize(value);
    return this.exclusive(pluginId, async() => {
      const data = await this.read(pluginId);
      if (serialized === undefined) delete data[name];
      else data[name] = JSON.parse(serialized);
      const text = JSON.stringify(data);
      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes > this.maxBytes) throw new PluginStorageError('quota_exceeded', `Plugin storage is limited to ${ this.maxBytes } bytes.`);
      await this.write(pluginId, text);
      return { bytes };
    });
  }

  private key(key: unknown): string {
    if (typeof key !== 'string' || !key || key.length > PluginStorageRepository.MAX_KEY_LENGTH) {
      throw new PluginStorageError('invalid_key', `A storage key must be a string of 1-${ PluginStorageRepository.MAX_KEY_LENGTH } characters.`);
    }
    return key;
  }

  private serialize(value: unknown): string {
    let text: string | undefined;
    try { text = JSON.stringify(value) } catch { text = undefined }
    if (text === undefined) throw new PluginStorageError('invalid_value', 'A storage value must be JSON.');
    return text;
  }

  private file(pluginId: string): string {
    if (typeof pluginId !== 'string' || !PLUGIN_ID_PATTERN.test(pluginId)) throw new Error(`Invalid plugin id "${ String(pluginId) }"`);
    return path.join(this.pluginsRoot, pluginId, PluginStorageRepository.FILE_NAME);
  }

  private async read(pluginId: string): Promise<Record<string, unknown>> {
    let text: string;
    try { text = await fs.promises.readFile(this.file(pluginId), 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {} }
  }

  private async write(pluginId: string, text: string): Promise<void> {
    const file = this.file(pluginId);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const temp = `${ file }.${ process.pid }.${ Date.now() }.tmp`;
    await fs.promises.writeFile(temp, text, { mode: 0o600 });
    await fs.promises.rename(temp, file);
  }

  private exclusive<T>(pluginId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(pluginId) ?? Promise.resolve();
    const run = previous.then(work, work);
    const tail = run.catch(() => undefined);
    this.queues.set(pluginId, tail);
    void tail.then(() => { if (this.queues.get(pluginId) === tail) this.queues.delete(pluginId) });
    return run;
  }
}

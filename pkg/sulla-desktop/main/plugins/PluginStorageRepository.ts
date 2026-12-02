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

/** Bounded output buffer: holds at most a few hundred chunks, and never exceeds the storage quota. */
class PluginStorageJsonOutput {
  private static readonly CHUNK_CHARS = 4096;
  private readonly chunks: string[] = [];
  private pending = '';
  private bytes = 0;

  constructor(private readonly maxBytes: number) {}

  append(value: string): void {
    const bytes = Buffer.byteLength(value, 'utf8');
    if (this.bytes + bytes > this.maxBytes) {
      throw new PluginStorageError('quota_exceeded', `Plugin storage is limited to ${ this.maxBytes } bytes.`);
    }
    this.bytes += bytes;
    if (value.length >= PluginStorageJsonOutput.CHUNK_CHARS) {
      this.flush();
      this.chunks.push(value);
      return;
    }
    this.pending += value;
    if (this.pending.length >= PluginStorageJsonOutput.CHUNK_CHARS) this.flush();
  }

  finish(): string {
    this.flush();
    return this.chunks.join('');
  }

  private flush(): void {
    if (!this.pending) return;
    this.chunks.push(this.pending);
    this.pending = '';
  }
}

/** Preflights JSON size/depth before building a capped serialized string. */
class PluginStorageValueSerializer {
  private static readonly MAX_DEPTH = 64;

  constructor(private readonly maxBytes: number) {}

  serialize(value: unknown): string {
    const estimated = this.estimate(value, 0, new Set<object>());
    if (estimated > this.maxBytes) this.quotaExceeded();
    const output = new PluginStorageJsonOutput(this.maxBytes);
    this.appendValue(value, 0, new Set<object>(), output);
    return output.finish();
  }

  private estimate(value: unknown, depth: number, ancestors: Set<object>): number {
    if (depth > PluginStorageValueSerializer.MAX_DEPTH) this.invalidValue('A storage value is nested too deeply.');
    if (value === null) return 4;
    if (typeof value === 'string') return this.jsonStringBytes(value);
    if (typeof value === 'boolean') return value ? 4 : 5;
    if (typeof value === 'number') return Buffer.byteLength(this.numberValue(value), 'utf8');
    if (typeof value !== 'object') this.invalidValue('A storage value must contain only JSON values.');
    if (ancestors.has(value)) this.invalidValue('A storage value cannot contain a cycle.');

    ancestors.add(value);
    try {
      if (Array.isArray(value)) return this.estimateArray(value, depth, ancestors);
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) this.invalidValue('A storage value must contain only plain JSON objects.');
      let bytes = 2;
      let first = true;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !('value' in descriptor)) this.invalidValue('A storage value cannot contain accessors.');
        if (!first) bytes = this.add(bytes, 1);
        bytes = this.add(bytes, this.jsonStringBytes(key));
        bytes = this.add(bytes, 1);
        bytes = this.add(bytes, this.estimate(descriptor.value, depth + 1, ancestors));
        first = false;
      }
      return bytes;
    } finally { ancestors.delete(value) }
  }

  private estimateArray(value: unknown[], depth: number, ancestors: Set<object>): number {
    if (value.length > this.maxBytes) this.quotaExceeded();
    let bytes = 2;
    for (let index = 0; index < value.length; index++) {
      if (index) bytes = this.add(bytes, 1);
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor) bytes = this.add(bytes, 4); // JSON.stringify serializes sparse slots as null.
      else if (!('value' in descriptor)) this.invalidValue('A storage value cannot contain accessors.');
      else bytes = this.add(bytes, this.estimate(descriptor.value, depth + 1, ancestors));
    }
    return bytes;
  }

  private appendValue(value: unknown, depth: number, ancestors: Set<object>, output: PluginStorageJsonOutput): void {
    if (depth > PluginStorageValueSerializer.MAX_DEPTH) this.invalidValue('A storage value is nested too deeply.');
    if (value === null) { output.append('null'); return }
    if (typeof value === 'string') { output.append(JSON.stringify(value)); return }
    if (typeof value === 'boolean') { output.append(value ? 'true' : 'false'); return }
    if (typeof value === 'number') { output.append(this.numberValue(value)); return }
    if (typeof value !== 'object') this.invalidValue('A storage value must contain only JSON values.');
    if (ancestors.has(value)) this.invalidValue('A storage value cannot contain a cycle.');

    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        output.append('[');
        for (let index = 0; index < value.length; index++) {
          if (index) output.append(',');
          const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
          if (!descriptor) output.append('null');
          else if (!('value' in descriptor)) this.invalidValue('A storage value cannot contain accessors.');
          else this.appendValue(descriptor.value, depth + 1, ancestors, output);
        }
        output.append(']');
        return;
      }
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) this.invalidValue('A storage value must contain only plain JSON objects.');
      output.append('{');
      let first = true;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !('value' in descriptor)) this.invalidValue('A storage value cannot contain accessors.');
        if (!first) output.append(',');
        output.append(JSON.stringify(key));
        output.append(':');
        this.appendValue(descriptor.value, depth + 1, ancestors, output);
        first = false;
      }
      output.append('}');
    } finally { ancestors.delete(value) }
  }

  /** Computes exact JSON string bytes without allocating the escaped copy. */
  private jsonStringBytes(value: string): number {
    let bytes = 2;
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) bytes = this.add(bytes, 2);
      else if (code < 0x20) bytes = this.add(bytes, 6);
      else if (code >= 0xd800 && code <= 0xdbff) {
        const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes = this.add(bytes, 4);
          index++;
        } else bytes = this.add(bytes, 6);
      } else if (code >= 0xdc00 && code <= 0xdfff) bytes = this.add(bytes, 6);
      else if (code <= 0x7f) bytes = this.add(bytes, 1);
      else if (code <= 0x7ff) bytes = this.add(bytes, 2);
      else bytes = this.add(bytes, 3);
    }
    return bytes;
  }

  private numberValue(value: number): string {
    return Number.isFinite(value) ? String(value) : 'null';
  }

  private add(bytes: number, increment: number): number {
    const total = bytes + increment;
    if (total > this.maxBytes) this.quotaExceeded();
    return total;
  }

  private quotaExceeded(): never {
    throw new PluginStorageError('quota_exceeded', `Plugin storage is limited to ${ this.maxBytes } bytes.`);
  }

  private invalidValue(message: string): never {
    throw new PluginStorageError('invalid_value', message);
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

  constructor(
    private readonly pluginsRoot: string,
    private readonly maxBytes: number = PLUGIN_STORAGE_MAX_BYTES,
    private readonly serializer: PluginStorageValueSerializer = new PluginStorageValueSerializer(maxBytes),
  ) {}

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
      const text = this.serialize(data);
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
    return this.serializer.serialize(value);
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

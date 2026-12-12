// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import { V7ReplayFileSource, V7ReplaySourceParser } from './V7ReplaySource';
import type { V7ReplaySourceArtifact } from './V7ReplaySink';

export interface V7ReplayReadonlyStat {
  readonly isFile: boolean;
  readonly size: number;
  readonly device: string;
  readonly inode: string;
  readonly modifiedAtMs: number;
}

export interface V7ReplayReadonlyFileHandle {
  stat(): Promise<V7ReplayReadonlyStat>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<number>;
  close(): Promise<void>;
}

export interface V7ReplayReadonlyFileSystem {
  realpath(path: string): Promise<string>;
  openReadOnly(path: string): Promise<V7ReplayReadonlyFileHandle>;
}

export interface V7ReplayLoadedFixture {
  readonly sourceFile: V7ReplayFileSource;
  readonly artifact: V7ReplaySourceArtifact;
}

interface V7ReplayFixtureManifest {
  readonly sourceFile: string;
  readonly sourceBytes: number;
  readonly sourceSha256: string;
}

/** Reads one explicit synthetic fixture; it never discovers or exports live memory. */
export class V7ReplayFixtureReader {
  static readonly MANIFEST_FILE = 'v7-replay.fixture-manifest';
  static readonly MAX_MANIFEST_BYTES = 8192;
  static readonly MAX_SOURCE_BYTES = 64 * 1024 * 1024;

  private readonly fixtureRoot: string;

  constructor(
    fixtureRoot: string,
    private readonly fileSystem: V7ReplayReadonlyFileSystem,
    private readonly sourceParser: V7ReplaySourceParser
  ) {
    if (!isAbsolute(fixtureRoot)) throw new Error('Replay fixture root must be an explicit absolute path');
    this.fixtureRoot = resolve(fixtureRoot);
  }

  async read(): Promise<V7ReplayLoadedFixture> {
    const root = await this.fileSystem.realpath(this.fixtureRoot);
    const manifestPath = join(root, V7ReplayFixtureReader.MANIFEST_FILE);
    const manifestBytes = await this.readBoundedFile(manifestPath, root, V7ReplayFixtureReader.MAX_MANIFEST_BYTES);
    const manifestContents = this.decodeUtf8(manifestBytes);
    const manifest = this.parseManifest(manifestContents);
    if (manifest.sourceBytes > V7ReplayFixtureReader.MAX_SOURCE_BYTES) {
      throw new Error('Replay fixture source exceeds the configured byte limit');
    }

    const sourcePath = join(root, manifest.sourceFile);
    const sourceBytes = await this.readBoundedFile(
      sourcePath,
      root,
      V7ReplayFixtureReader.MAX_SOURCE_BYTES,
      manifest.sourceBytes
    );
    const sourceSha256 = this.sha256(sourceBytes);
    if (sourceSha256 !== manifest.sourceSha256) throw new Error('Replay fixture source digest does not match its manifest');

    const sourceContents = this.decodeUtf8(sourceBytes);
    const sourceFile = new V7ReplayFileSource(
      'synthetic-v7-replay:' + sourceSha256.slice(0, 16),
      sourceContents
    );
    if (sourceFile.sha256 !== sourceSha256) throw new Error('Replay fixture source bytes are not preserved by UTF-8 decoding');

    // Keep the established parser as the single v7 format authority.
    this.sourceParser.parse(sourceFile);
    const manifestSha256 = this.sha256(manifestBytes);
    return Object.freeze({
      sourceFile,
      artifact: Object.freeze({
        profile: 'synthetic',
        manifestVersion: 1,
        manifestSha256,
        manifestContents,
        sourceByteLength: sourceBytes.byteLength,
        sourceContents,
      }),
    });
  }

  private async readBoundedFile(
    path: string,
    root: string,
    maxBytes: number,
    expectedBytes?: number
  ): Promise<Buffer> {
    const resolved = await this.fileSystem.realpath(path);
    if (dirname(resolved) !== root || basename(resolved) !== basename(path)) {
      throw new Error('Replay fixture files must be regular children of the explicit fixture root');
    }

    const handle = await this.fileSystem.openReadOnly(path);
    try {
      const before = await handle.stat();
      if (!before.isFile || !Number.isSafeInteger(before.size) || before.size <= 0 || before.size > maxBytes) {
        throw new Error('Replay fixture file is not a bounded regular file');
      }
      if (expectedBytes !== undefined && before.size !== expectedBytes) {
        throw new Error('Replay fixture source size does not match its manifest');
      }

      const bytes = Buffer.allocUnsafe(before.size);
      let offset = 0;
      while (offset < bytes.byteLength) {
        const count = await handle.read(bytes, offset, bytes.byteLength - offset, offset);
        if (count <= 0) throw new Error('Replay fixture changed during its read-only snapshot');
        offset += count;
      }

      const extraByte = Buffer.allocUnsafe(1);
      if (await handle.read(extraByte, 0, 1, bytes.byteLength) !== 0) {
        throw new Error('Replay fixture changed during its read-only snapshot');
      }
      const after = await handle.stat();
      if (!this.sameFile(before, after) || after.size !== bytes.byteLength) {
        throw new Error('Replay fixture changed during its read-only snapshot');
      }
      return bytes;
    } finally {
      await handle.close();
    }
  }

  private sameFile(left: V7ReplayReadonlyStat, right: V7ReplayReadonlyStat): boolean {
    return left.isFile === right.isFile &&
      left.size === right.size &&
      left.device === right.device &&
      left.inode === right.inode &&
      left.modifiedAtMs === right.modifiedAtMs;
  }

  private decodeUtf8(bytes: Uint8Array): string {
    let contents: string;
    try {
      contents = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new Error('Replay fixture must be strict UTF-8');
    }
    if (contents.startsWith('\uFEFF')) throw new Error('Replay fixture BOM is not supported');
    return contents;
  }

  private parseManifest(contents: string): V7ReplayFixtureManifest {
    const lines = contents.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    const values = new Map<string, string>();
    for (const line of lines) {
      const separator = line.indexOf('=');
      if (separator <= 0 || separator === line.length - 1) throw new Error('Replay fixture manifest is malformed');
      const key = line.slice(0, separator);
      const value = line.slice(separator + 1);
      if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key) || values.has(key)) {
        throw new Error('Replay fixture manifest contains duplicate or invalid fields');
      }
      values.set(key, value);
    }

    const allowed = ['format', 'profile', 'manifestVersion', 'exportVersion', 'sourceFile', 'sourceBytes', 'sourceSha256'];
    if (values.size !== allowed.length || allowed.some((key) => !values.has(key))) {
      throw new Error('Replay fixture manifest fields are incomplete or unknown');
    }
    if (values.get('format') !== 'sulla-v7-replay-fixture-v1' ||
        values.get('profile') !== 'synthetic' ||
        values.get('manifestVersion') !== '1' ||
        values.get('exportVersion') !== '7') {
      throw new Error('Replay fixture manifest must declare the synthetic v7 format');
    }

    const sourceFile = values.get('sourceFile') ?? '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sourceFile) ||
        sourceFile === '.' ||
        sourceFile === '..' ||
        sourceFile.includes('..')) {
      throw new Error('Replay fixture source file must be a simple filename');
    }
    const sourceBytesText = values.get('sourceBytes') ?? '';
    if (!/^[1-9][0-9]*$/.test(sourceBytesText)) throw new Error('Replay fixture manifest byte count is invalid');
    const sourceBytes = Number(sourceBytesText);
    if (!Number.isSafeInteger(sourceBytes)) throw new Error('Replay fixture manifest byte count is invalid');
    const sourceSha256 = values.get('sourceSha256') ?? '';
    if (!/^[a-f0-9]{64}$/.test(sourceSha256)) throw new Error('Replay fixture manifest digest is invalid');
    return Object.freeze({ sourceFile, sourceBytes, sourceSha256 });
  }

  private sha256(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex');
  }
}

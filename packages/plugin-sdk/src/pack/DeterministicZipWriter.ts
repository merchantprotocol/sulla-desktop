// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { deflateRawSync } from 'node:zlib';

import { Crc32 } from './Crc32.js';

export interface ZipEntryInput {
  /** Relative POSIX path. */
  path: string;
  data: Uint8Array;
}

/**
 * Writes a byte-for-byte reproducible zip: entries sorted by path, a fixed timestamp
 * (1980-01-01 00:00), fixed Unix mode 0644, no extra fields, no comments, and deflate
 * at level 9 (or stored when deflate doesn't shrink the file). The same files give the
 * same bytes, and so the same sha256, on every machine running the same zlib.
 */
export class DeterministicZipWriter {
  private static readonly DOS_TIME = 0;
  private static readonly DOS_DATE = (0 << 9) | (1 << 5) | 1;
  private static readonly UTF8_FLAG = 0x0800;
  private static readonly VERSION = 20;
  private static readonly MADE_BY_UNIX = (3 << 8) | 20;
  private static readonly FILE_MODE = (0o100644 << 16) >>> 0;

  constructor(private readonly crc: Crc32 = new Crc32()) {}

  write(inputs: readonly ZipEntryInput[]): Buffer {
    const entries = [...inputs].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    for (let i = 1; i < entries.length; i++) {
      if (entries[i].path === entries[i - 1].path) throw new Error(`duplicate zip entry "${ entries[i].path }"`);
    }

    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;
    for (const entry of entries) {
      const name = Buffer.from(entry.path, 'utf8');
      const raw = Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
      const deflated = deflateRawSync(raw, { level: 9 });
      const stored = deflated.length >= raw.length;
      const body = stored ? raw : deflated;
      const fields = { method: stored ? 0 : 8, crc: this.crc.of(raw), compressed: body.length, size: raw.length };

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034B50, 0);
      local.writeUInt16LE(DeterministicZipWriter.VERSION, 4);
      local.writeUInt16LE(DeterministicZipWriter.UTF8_FLAG, 6);
      local.writeUInt16LE(fields.method, 8);
      local.writeUInt16LE(DeterministicZipWriter.DOS_TIME, 10);
      local.writeUInt16LE(DeterministicZipWriter.DOS_DATE, 12);
      local.writeUInt32LE(fields.crc, 14);
      local.writeUInt32LE(fields.compressed, 18);
      local.writeUInt32LE(fields.size, 22);
      local.writeUInt16LE(name.length, 26);
      local.writeUInt16LE(0, 28);
      locals.push(local, name, body);

      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014B50, 0);
      central.writeUInt16LE(DeterministicZipWriter.MADE_BY_UNIX, 4);
      central.writeUInt16LE(DeterministicZipWriter.VERSION, 6);
      central.writeUInt16LE(DeterministicZipWriter.UTF8_FLAG, 8);
      central.writeUInt16LE(fields.method, 10);
      central.writeUInt16LE(DeterministicZipWriter.DOS_TIME, 12);
      central.writeUInt16LE(DeterministicZipWriter.DOS_DATE, 14);
      central.writeUInt32LE(fields.crc, 16);
      central.writeUInt32LE(fields.compressed, 20);
      central.writeUInt32LE(fields.size, 24);
      central.writeUInt16LE(name.length, 28);
      central.writeUInt16LE(0, 30);
      central.writeUInt16LE(0, 32);
      central.writeUInt16LE(0, 34);
      central.writeUInt16LE(0, 36);
      central.writeUInt32LE(DeterministicZipWriter.FILE_MODE, 38);
      central.writeUInt32LE(offset, 42);
      centrals.push(central, name);

      offset += local.length + name.length + body.length;
    }

    const directory = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054B50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(0, 20);
    return Buffer.concat([...locals, directory, end]);
  }
}

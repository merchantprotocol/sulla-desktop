// SPDX-License-Identifier: GPL-2.0-or-later
import { crc32, inflateRawSync } from 'node:zlib';

/**
 * Minimal, strict zip reader for test assertions. It deliberately shares no code
 * with the product's xlsx library, so the round-trip checker is an independent oracle.
 */
export class ZipPackageReader {
  read(data: Buffer): Map<string, Buffer> {
    const end = this.endOfCentralDirectory(data);
    const count = data.readUInt16LE(end + 10);
    const parts = new Map<string, Buffer>();
    let offset = data.readUInt32LE(end + 16);

    for (let index = 0; index < count; index++) {
      if (data.readUInt32LE(offset) !== 0x02014b50) throw new Error('Corrupt zip: bad central directory entry');
      const method = data.readUInt16LE(offset + 10);
      const checksum = data.readUInt32LE(offset + 16);
      const packedSize = data.readUInt32LE(offset + 20);
      const size = data.readUInt32LE(offset + 24);
      const nameLength = data.readUInt16LE(offset + 28);
      const skip = data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32);
      const local = data.readUInt32LE(offset + 42);
      const name = data.toString('utf8', offset + 46, offset + 46 + nameLength);

      offset += 46 + nameLength + skip;
      if (name.endsWith('/')) continue;
      if (parts.has(name)) throw new Error(`Corrupt package: duplicate part ${ name }`);
      if (data.readUInt32LE(local) !== 0x04034b50) throw new Error(`Corrupt zip: bad local header for ${ name }`);
      const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
      const packed = data.subarray(start, start + packedSize);

      if (method !== 0 && method !== 8) throw new Error(`Unsupported zip method ${ method } for ${ name }`);
      const content = method === 8 ? inflateRawSync(packed) : Buffer.from(packed);

      if (content.length !== size || crc32(content) !== checksum) throw new Error(`Corrupt zip: size/CRC mismatch in ${ name }`);
      parts.set(name, content);
    }

    return parts;
  }

  /** Each entry's local header plus compressed bytes, exactly as stored. */
  rawEntries(data: Buffer): Map<string, Buffer> {
    const end = this.endOfCentralDirectory(data);
    const entries = new Map<string, Buffer>();
    let offset = data.readUInt32LE(end + 16);

    for (let index = 0; index < data.readUInt16LE(end + 10); index++) {
      const packedSize = data.readUInt32LE(offset + 20);
      const nameLength = data.readUInt16LE(offset + 28);
      const local = data.readUInt32LE(offset + 42);
      const name = data.toString('utf8', offset + 46, offset + 46 + nameLength);
      const length = 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28) + packedSize;

      entries.set(name, data.subarray(local, local + length));
      offset += 46 + nameLength + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32);
    }

    return entries;
  }

  private endOfCentralDirectory(data: Buffer): number {
    for (let offset = data.length - 22; offset >= Math.max(0, data.length - 65_557); offset--) {
      if (data.readUInt32LE(offset) === 0x06054b50) return offset;
    }
    throw new Error('Not a zip package: no end-of-central-directory record');
  }
}

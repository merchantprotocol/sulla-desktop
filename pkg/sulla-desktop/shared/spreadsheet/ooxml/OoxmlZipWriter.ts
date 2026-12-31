// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { deflateSync, Inflate } from 'fflate';
import { OoxmlCrc32 } from './OoxmlCrc32';

interface ZipEntry {
  name: string;
  central: Uint8Array;
  localRecord: Uint8Array;
  compressed: Uint8Array;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

/** Errors here mean the package cannot safely be opened or modified. */
export class OoxmlZipCorruptError extends Error {}

/** Writes OOXML ZIPs while copying every untouched local record byte-for-byte. */
export class OoxmlZipWriter {
  private static readonly MAX_PART_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
  private static readonly MAX_PACKAGE_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;
  private static readonly MAX_RATIO_CHECK_BYTES = 1024 * 1024;
  private static readonly MAX_COMPRESSION_RATIO = 200;

  private readonly original: Uint8Array;
  private readonly entries: ZipEntry[];
  private readonly byName = new Map<string, ZipEntry>();
  private readonly endOffset: number;
  private readonly prefix: Uint8Array;
  private readonly endComment: Uint8Array;
  private readonly checksum = new OoxmlCrc32();

  constructor(data: Uint8Array) {
    this.original = new Uint8Array(data);
    const end = this.findEndRecord();
    const view = this.view();
    const disk = view.getUint16(end + 4, true);
    const centralDisk = view.getUint16(end + 6, true);
    const diskCount = view.getUint16(end + 8, true);
    const entryCount = view.getUint16(end + 10, true);
    const centralSize = view.getUint32(end + 12, true);
    const centralOffset = view.getUint32(end + 16, true);
    const commentLength = view.getUint16(end + 20, true);

    if (disk || centralDisk || diskCount !== entryCount) throw new OoxmlZipCorruptError('Multi-disk ZIP packages are not supported');
    if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) throw new OoxmlZipCorruptError('ZIP64 packages are not supported');
    if (end + 22 + commentLength !== this.original.length || centralOffset + centralSize !== end) throw new OoxmlZipCorruptError('Corrupt ZIP central directory bounds');
    this.endOffset = end;
    this.endComment = this.original.slice(end + 22);
    this.entries = this.readEntries(centralOffset, entryCount);
    this.validateDeclaredSizes(this.entries);
    const firstLocal = this.entries.length ? Math.min(...this.entries.map(entry => entry.localOffset)) : 0;
    this.prefix = this.original.slice(0, firstLocal);
  }

  get partNames(): readonly string[] {
    return this.entries.map(entry => entry.name);
  }

  hasPart(name: string): boolean {
    return this.byName.has(name);
  }

  readPart(name: string): Uint8Array {
    const entry = this.byName.get(name);

    if (!entry) throw new OoxmlZipCorruptError(`Missing ZIP part ${ name }`);
    if (entry.method !== 0 && entry.method !== 8) throw new OoxmlZipCorruptError(`Unsupported ZIP compression method ${ entry.method } for ${ name }`);
    const content = entry.method === 8 ? this.inflatePart(entry) : new Uint8Array(entry.compressed);

    if (content.length !== entry.size || this.checksum.calculate(content) !== entry.crc) throw new OoxmlZipCorruptError(`Corrupt ZIP data for ${ name }`);

    return new Uint8Array(content);
  }

  private validateDeclaredSizes(entries: readonly ZipEntry[]): void {
    let total = 0;

    for (const entry of entries) {
      if (entry.size > OoxmlZipWriter.MAX_PART_UNCOMPRESSED_BYTES) {
        throw new OoxmlZipCorruptError(`ZIP part ${ entry.name } exceeds the 256 MB uncompressed safety limit`);
      }
      total += entry.size;
      if (total > OoxmlZipWriter.MAX_PACKAGE_UNCOMPRESSED_BYTES) {
        throw new OoxmlZipCorruptError('ZIP package exceeds the 1 GB declared uncompressed safety limit');
      }
      if (entry.size > OoxmlZipWriter.MAX_RATIO_CHECK_BYTES
        && entry.size / Math.max(entry.compressedSize, 1) > OoxmlZipWriter.MAX_COMPRESSION_RATIO) {
        throw new OoxmlZipCorruptError(`ZIP part ${ entry.name } exceeds the 200:1 compression-ratio safety limit`);
      }
    }
  }

  private inflatePart(entry: ZipEntry): Uint8Array {
    const content = new Uint8Array(entry.size);
    let written = 0;
    const inflater = new Inflate({}, (chunk: Uint8Array, _final: boolean): void => {
      if (chunk.length > entry.size - written) {
        throw new OoxmlZipCorruptError(`ZIP part ${ entry.name } inflated beyond its declared size`);
      }
      content.set(chunk, written);
      written += chunk.length;
    });

    inflater.push(entry.compressed, true);
    if (written !== entry.size) throw new OoxmlZipCorruptError(`Corrupt ZIP data for ${ entry.name }: inflated size does not match its declaration`);

    return content;
  }

  write(changed: ReadonlyMap<string, Uint8Array>, removed: ReadonlySet<string> = new Set()): Uint8Array {
    if (!changed.size && !removed.size) return new Uint8Array(this.original);
    const existingNames = new Set(this.entries.map(entry => entry.name));
    const outputEntries: Array<{ name: string; local: Uint8Array; central: Uint8Array }> = [];
    let localOffset = this.prefix.length;

    for (const entry of this.entries) {
      if (removed.has(entry.name)) continue;
      const update = changed.get(entry.name);
      const local = update ? this.writeChangedLocal(entry, update) : entry.localRecord;

      const headerLength = 30 + this.readU16(entry.localOffset + 26) + this.readU16(entry.localOffset + 28);

      this.ensureZip32(localOffset, update?.length ?? entry.size, update ? local.length - headerLength : entry.compressedSize);
      const central = update ? this.writeChangedCentral(entry.central, localOffset, update) : this.writeCentralOffset(entry.central, localOffset);

      outputEntries.push({ name: entry.name, local, central });
      localOffset += local.length;
    }
    for (const [name, content] of changed) {
      if (existingNames.has(name) || removed.has(name)) continue;
      const local = this.writeNewLocal(name, content);

      this.ensureZip32(localOffset, content.length, local.length - 30 - new TextEncoder().encode(name).length);

      outputEntries.push({ name, local, central: this.writeNewCentral(name, content, localOffset) });
      localOffset += local.length;
    }

    if (outputEntries.length >= 0xffff) throw new OoxmlZipCorruptError('ZIP entry count would require ZIP64');
    const localBytes = this.concat([this.prefix, ...outputEntries.map(entry => entry.local)]);
    const centralBytes = this.concat(outputEntries.map(entry => entry.central));
    const endRecord = this.writeEndRecord(outputEntries.length, centralBytes.length, localBytes.length);

    return this.concat([localBytes, centralBytes, endRecord, this.endComment]);
  }

  private readEntries(centralOffset: number, entryCount: number): ZipEntry[] {
    const entries: ZipEntry[] = [];
    const names = new Set<string>();
    const foldedNames = new Set<string>();
    const localRanges: Array<[number, number, string]> = [];
    let cursor = centralOffset;

    for (let index = 0; index < entryCount; index++) {
      if (this.readU32(cursor) !== 0x02014b50) throw new OoxmlZipCorruptError('Corrupt ZIP central directory entry');
      const view = this.view();
      const versionMade = view.getUint16(cursor + 4, true);
      const versionNeeded = view.getUint16(cursor + 6, true);
      const flags = view.getUint16(cursor + 8, true);
      const method = view.getUint16(cursor + 10, true);
      const modifiedTime = view.getUint16(cursor + 12, true);
      const modifiedDate = view.getUint16(cursor + 14, true);
      const crc = view.getUint32(cursor + 16, true);
      const compressedSize = view.getUint32(cursor + 20, true);
      const size = view.getUint32(cursor + 24, true);
      const nameLength = view.getUint16(cursor + 28, true);
      const extraLength = view.getUint16(cursor + 30, true);
      const commentLength = view.getUint16(cursor + 32, true);
      const diskStart = view.getUint16(cursor + 34, true);
      const localOffset = view.getUint32(cursor + 42, true);
      const centralLength = 46 + nameLength + extraLength + commentLength;

      if (cursor + centralLength > this.endOffset) throw new OoxmlZipCorruptError('Corrupt ZIP central directory length');
      if (diskStart || compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) throw new OoxmlZipCorruptError('ZIP64 or multi-disk entries are not supported');
      if (flags & (0x0001 | 0x0040 | 0x2000)) throw new OoxmlZipCorruptError('Encrypted ZIP entries are not supported');
      const nameBytes = this.original.slice(cursor + 46, cursor + 46 + nameLength);
      const name = this.decodeName(nameBytes);
      const lowerName = name.toLocaleLowerCase('en-US');

      if (names.has(name) || foldedNames.has(lowerName)) throw new OoxmlZipCorruptError(`Duplicate or case-duplicate ZIP part ${ name }`);
      if (this.hasZip64Extra(cursor + 46 + nameLength, extraLength)) throw new OoxmlZipCorruptError(`ZIP64 entry ${ name } is not supported`);
      names.add(name);
      foldedNames.add(lowerName);
      const local = this.readLocalRecord(name, nameBytes, localOffset, versionNeeded, flags, method, modifiedTime, modifiedDate, crc, compressedSize, size);
      localRanges.push([localOffset, localOffset + local.record.length, name]);
      const central = this.original.slice(cursor, cursor + centralLength);
      const entry = { name, central, localRecord: local.record, compressed: local.compressed, method, flags, crc, compressedSize, size, localOffset };

      entries.push(entry);
      this.byName.set(name, entry);
      cursor += centralLength;
      if (versionMade === 0xffff) throw new OoxmlZipCorruptError(`ZIP64 entry ${ name } is not supported`);
    }
    if (cursor !== this.endOffset) throw new OoxmlZipCorruptError('Corrupt ZIP central directory size');
    localRanges.sort((left, right) => left[0] - right[0]);
    for (let index = 1; index < localRanges.length; index++) {
      if (localRanges[index][0] < localRanges[index - 1][1]) throw new OoxmlZipCorruptError(`Overlapping ZIP entries ${ localRanges[index - 1][2] } and ${ localRanges[index][2] }`);
    }

    return entries;
  }

  private readLocalRecord(
    name: string, centralName: Uint8Array, offset: number, centralVersion: number, flags: number,
    method: number, modifiedTime: number, modifiedDate: number, crc: number, packedSize: number, size: number,
  ): { record: Uint8Array; compressed: Uint8Array } {
    if (this.readU32(offset) !== 0x04034b50 || offset + 30 > this.endOffset) throw new OoxmlZipCorruptError(`Corrupt local ZIP header for ${ name }`);
    const view = this.view();
    const version = view.getUint16(offset + 4, true);
    const localFlags = view.getUint16(offset + 6, true);
    const localMethod = view.getUint16(offset + 8, true);
    const localTime = view.getUint16(offset + 10, true);
    const localDate = view.getUint16(offset + 12, true);
    const localCrc = view.getUint32(offset + 14, true);
    const localPacked = view.getUint32(offset + 18, true);
    const localSize = view.getUint32(offset + 22, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    const dataEnd = dataStart + packedSize;
    const localName = this.original.slice(nameStart, nameStart + nameLength);

    if (version !== centralVersion || localFlags !== flags || localMethod !== method || localTime !== modifiedTime || localDate !== modifiedDate || this.compareBytes(localName, centralName)) {
      throw new OoxmlZipCorruptError(`Central/local ZIP header mismatch for ${ name }`);
    }
    if (this.hasZip64Extra(nameStart + nameLength, extraLength)) throw new OoxmlZipCorruptError(`ZIP64 local entry ${ name } is not supported`);
    if (dataEnd > this.endOffset || localPacked === 0xffffffff || localSize === 0xffffffff) throw new OoxmlZipCorruptError(`Corrupt local ZIP data bounds for ${ name }`);
    if (!(flags & 0x0008) && (localCrc !== crc || localPacked !== packedSize || localSize !== size)) throw new OoxmlZipCorruptError(`Central/local ZIP size mismatch for ${ name }`);
    if ((flags & 0x0008) && ((localCrc && localCrc !== crc) || (localPacked && localPacked !== packedSize) || (localSize && localSize !== size))) {
      throw new OoxmlZipCorruptError(`Central/local ZIP descriptor mismatch for ${ name }`);
    }
    let recordEnd = dataEnd;

    if (flags & 0x0008) {
      const descriptorStart = dataEnd;
      const hasSignature = this.readU32(descriptorStart) === 0x08074b50;
      const values = descriptorStart + (hasSignature ? 4 : 0);

      if (values + 12 > this.endOffset || this.readU32(values) !== crc || this.readU32(values + 4) !== packedSize || this.readU32(values + 8) !== size) {
        throw new OoxmlZipCorruptError(`Corrupt ZIP data descriptor for ${ name }`);
      }
      recordEnd += hasSignature ? 16 : 12;
    }

    return { record: this.original.slice(offset, recordEnd), compressed: this.original.slice(dataStart, dataEnd) };
  }

  private writeChangedLocal(entry: ZipEntry, content: Uint8Array): Uint8Array {
    const headerLength = 30 + this.readU16(entry.localOffset + 26) + this.readU16(entry.localOffset + 28);
    const header = entry.localRecord.slice(0, headerLength);
    const compressed = deflateSync(content);
    const checksum = this.checksum.calculate(content);
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);

    view.setUint16(6, entry.flags & ~0x0008, true);
    view.setUint16(8, 8, true);
    view.setUint32(14, checksum, true);
    view.setUint32(18, compressed.length, true);
    view.setUint32(22, content.length, true);

    return this.concat([header, compressed]);
  }

  private writeChangedCentral(source: Uint8Array, offset: number, content: Uint8Array): Uint8Array {
    const central = new Uint8Array(source);
    const view = new DataView(central.buffer, central.byteOffset, central.byteLength);
    const compressed = deflateSync(content);

    view.setUint16(8, view.getUint16(8, true) & ~0x0008, true);
    view.setUint16(10, 8, true);
    view.setUint32(16, this.checksum.calculate(content), true);
    view.setUint32(20, compressed.length, true);
    view.setUint32(24, content.length, true);
    view.setUint32(42, offset, true);

    return central;
  }

  private writeCentralOffset(source: Uint8Array, offset: number): Uint8Array {
    const central = new Uint8Array(source);

    new DataView(central.buffer, central.byteOffset, central.byteLength).setUint32(42, offset, true);

    return central;
  }

  private writeNewLocal(name: string, content: Uint8Array): Uint8Array {
    const nameBytes = new TextEncoder().encode(name);
    const compressed = deflateSync(content);
    const header = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(header.buffer);

    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true);
    view.setUint16(8, 8, true);
    view.setUint32(14, this.checksum.calculate(content), true);
    view.setUint32(18, compressed.length, true);
    view.setUint32(22, content.length, true);
    view.setUint16(26, nameBytes.length, true);
    header.set(nameBytes, 30);

    return this.concat([header, compressed]);
  }

  private writeNewCentral(name: string, content: Uint8Array, offset: number): Uint8Array {
    const nameBytes = new TextEncoder().encode(name);
    const compressed = deflateSync(content);
    const central = new Uint8Array(46 + nameBytes.length);
    const view = new DataView(central.buffer);

    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 20, true);
    view.setUint16(8, 0x0800, true);
    view.setUint16(10, 8, true);
    view.setUint32(16, this.checksum.calculate(content), true);
    view.setUint32(20, compressed.length, true);
    view.setUint32(24, content.length, true);
    view.setUint16(28, nameBytes.length, true);
    view.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    return central;
  }

  private writeEndRecord(count: number, centralSize: number, centralOffset: number): Uint8Array {
    if (centralSize > 0xffffffff || centralOffset > 0xffffffff) throw new OoxmlZipCorruptError('ZIP output would require ZIP64');
    const end = new Uint8Array(22);
    const view = new DataView(end.buffer);

    view.setUint32(0, 0x06054b50, true);
    view.setUint16(8, count, true);
    view.setUint16(10, count, true);
    view.setUint32(12, centralSize, true);
    view.setUint32(16, centralOffset, true);
    view.setUint16(20, this.endComment.length, true);

    return end;
  }

  private ensureZip32(offset: number, size: number, compressedSize: number): void {
    if (offset > 0xffffffff || size > 0xffffffff || compressedSize > 0xffffffff) throw new OoxmlZipCorruptError('ZIP output would require ZIP64');
  }

  private hasZip64Extra(offset: number, length: number): boolean {
    let cursor = offset;
    const end = offset + length;

    while (cursor + 4 <= end) {
      const kind = this.readU16(cursor);
      const size = this.readU16(cursor + 2);

      if (cursor + 4 + size > end) throw new OoxmlZipCorruptError('Corrupt ZIP extra field');
      if (kind === 0x0001) return true;
      cursor += 4 + size;
    }
    if (cursor !== end) throw new OoxmlZipCorruptError('Corrupt ZIP extra field length');

    return false;
  }

  private decodeName(bytes: Uint8Array): string {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new OoxmlZipCorruptError('ZIP part name is not valid UTF-8');
    }
  }

  private findEndRecord(): number {
    for (let offset = this.original.length - 22; offset >= Math.max(0, this.original.length - 65_557); offset--) {
      if (this.readU32(offset) === 0x06054b50 && offset + 22 + this.readU16(offset + 20) === this.original.length) return offset;
    }

    throw new OoxmlZipCorruptError('Not a ZIP package: no end-of-central-directory record');
  }

  private readU16(offset: number): number {
    if (offset < 0 || offset + 2 > this.original.length) throw new OoxmlZipCorruptError('ZIP offset is out of bounds');

    return this.view().getUint16(offset, true);
  }

  private readU32(offset: number): number {
    if (offset < 0 || offset + 4 > this.original.length) return 0;

    return this.view().getUint32(offset, true);
  }

  private view(): DataView {
    return new DataView(this.original.buffer, this.original.byteOffset, this.original.byteLength);
  }

  private compareBytes(left: Uint8Array, right: Uint8Array): boolean {
    if (left.length !== right.length) return true;

    return left.some((value, index) => value !== right[index]);
  }

  private concat(parts: readonly Uint8Array[]): Uint8Array {
    const length = parts.reduce((total, part) => total + part.length, 0);
    const output = new Uint8Array(length);
    let offset = 0;

    for (const part of parts) {
      output.set(part, offset);
      offset += part.length;
    }

    return output;
  }
}

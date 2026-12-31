// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { deflateRawSync } from 'fflate';
import { OoxmlCrc32 } from './OoxmlCrc32';

/** Creates a small ZIP package for new, empty workbooks. */
export class OoxmlZipPackageFactory {
  private readonly checksum = new OoxmlCrc32();

  create(parts: ReadonlyMap<string, Uint8Array>): Uint8Array {
    if (parts.size >= 0xffff) throw new Error('Too many ZIP parts');
    const local: Uint8Array[] = [];
    const central: Uint8Array[] = [];
    let offset = 0;

    for (const [name, data] of parts) {
      const filename = new TextEncoder().encode(name);
      const compressed = deflateRawSync(data);
      const checksum = this.checksum.calculate(data);
      const localHeader = new Uint8Array(30 + filename.length);
      const localView = new DataView(localHeader.buffer);

      localView.setUint32(0, 0x04034b50, true);
      localView.setUint16(4, 20, true);
      localView.setUint16(6, 0x0800, true);
      localView.setUint16(8, 8, true);
      localView.setUint32(14, checksum, true);
      localView.setUint32(18, compressed.length, true);
      localView.setUint32(22, data.length, true);
      localView.setUint16(26, filename.length, true);
      localHeader.set(filename, 30);
      local.push(localHeader, compressed);

      const centralHeader = new Uint8Array(46 + filename.length);
      const centralView = new DataView(centralHeader.buffer);

      centralView.setUint32(0, 0x02014b50, true);
      centralView.setUint16(4, 20, true);
      centralView.setUint16(6, 20, true);
      centralView.setUint16(8, 0x0800, true);
      centralView.setUint16(10, 8, true);
      centralView.setUint32(16, checksum, true);
      centralView.setUint32(20, compressed.length, true);
      centralView.setUint32(24, data.length, true);
      centralView.setUint16(28, filename.length, true);
      centralView.setUint32(42, offset, true);
      centralHeader.set(filename, 46);
      central.push(centralHeader);
      offset += localHeader.length + compressed.length;
    }

    const localBytes = this.concat(local);
    const centralBytes = this.concat(central);
    const end = new Uint8Array(22);
    const endView = new DataView(end.buffer);

    endView.setUint32(0, 0x06054b50, true);
    endView.setUint16(8, parts.size, true);
    endView.setUint16(10, parts.size, true);
    endView.setUint32(12, centralBytes.length, true);
    endView.setUint32(16, localBytes.length, true);

    return this.concat([localBytes, centralBytes, end]);
  }

  private concat(parts: readonly Uint8Array[]): Uint8Array {
    const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;

    for (const part of parts) {
      output.set(part, offset);
      offset += part.length;
    }

    return output;
  }
}

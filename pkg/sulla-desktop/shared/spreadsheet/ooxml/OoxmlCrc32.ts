// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** ZIP CRC-32 calculator; ZIP compression itself stays delegated to fflate. */
export class OoxmlCrc32 {
  private readonly table = this.createTable();

  calculate(bytes: Uint8Array): number {
    let crc = 0xffffffff;

    for (const byte of bytes) crc = this.table[(crc ^ byte) & 0xff] ^ (crc >>> 8);

    return (crc ^ 0xffffffff) >>> 0;
  }

  private createTable(): Uint32Array {
    const table = new Uint32Array(256);

    for (let index = 0; index < table.length; index++) {
      let value = index;

      for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      table[index] = value >>> 0;
    }

    return table;
  }
}

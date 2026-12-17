// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Pure TypeScript QR Code (Byte mode, EC Level L, Versions 1–10) SVG renderer.
 * Zero external dependencies and zero network calls so pairing secrets never leave Desktop.
 */

interface QrVersionSpec {
  version:      number;
  dataCodewords: number;
  ecPerBlock:   number;
  blocks:       number;
  alignments:   number[];
}

// ISO/IEC 18004 Level L specs (covers up to 271 bytes — plenty for https://<host>:8443/#pair=<token>).
const VERSION_SPECS: readonly QrVersionSpec[] = [
  { version: 1,  dataCodewords: 19,  ecPerBlock: 7,  blocks: 1, alignments: [] },
  { version: 2,  dataCodewords: 34,  ecPerBlock: 10, blocks: 1, alignments: [6, 18] },
  { version: 3,  dataCodewords: 55,  ecPerBlock: 15, blocks: 1, alignments: [6, 22] },
  { version: 4,  dataCodewords: 80,  ecPerBlock: 20, blocks: 1, alignments: [6, 26] },
  { version: 5,  dataCodewords: 108, ecPerBlock: 26, blocks: 1, alignments: [6, 30] },
  { version: 6,  dataCodewords: 136, ecPerBlock: 18, blocks: 2, alignments: [6, 34] },
  { version: 7,  dataCodewords: 156, ecPerBlock: 20, blocks: 2, alignments: [6, 22, 38] },
  { version: 8,  dataCodewords: 194, ecPerBlock: 24, blocks: 2, alignments: [6, 24, 42] },
  { version: 9,  dataCodewords: 232, ecPerBlock: 30, blocks: 2, alignments: [6, 26, 46] },
  { version: 10, dataCodewords: 274, ecPerBlock: 18, blocks: 4, alignments: [6, 28, 50] },
];

// Format info bits for EC Level L (01) and mask patterns 0..7 (pre-masked with 0x5412).
const FORMAT_BITS_L: readonly number[] = [
  0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976,
];

// Version info 18-bit BCH codes for versions 7..10.
const VERSION_BITS: Readonly<Record<number, number>> = {
  7:  0x07c94,
  8:  0x085bc,
  9:  0x09a99,
  10: 0x0a4d3,
};

export class QrSvgEncoder {
  private readonly gfExp: Uint8Array;
  private readonly gfLog: Uint8Array;

  constructor() {
    this.gfExp = new Uint8Array(512);
    this.gfLog = new Uint8Array(256);
    let x = 1;
    for (let i = 0; i < 255; i++) {
      this.gfExp[i] = x;
      this.gfLog[x] = i;
      x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
    }
    for (let i = 255; i < 512; i++) this.gfExp[i] = this.gfExp[i - 255];
  }

  encodeMatrix(text: string): boolean[][] {
    const bytes = Buffer.from(text, 'utf8');
    const spec = this.pickVersion(bytes.length);
    const codewords = this.buildCodewords(bytes, spec);
    const size = spec.version * 4 + 17;
    const { modules, isFunction } = this.buildBaseMatrix(spec, size);
    this.placeDataBits(modules, isFunction, codewords);

    let bestMask = 0;
    let bestPenalty = Number.POSITIVE_INFINITY;
    let bestMatrix: boolean[][] = modules;

    for (let mask = 0; mask < 8; mask++) {
      const candidate = modules.map(row => [...row]);
      this.applyMask(candidate, isFunction, mask);
      this.drawFormatBits(candidate, FORMAT_BITS_L[mask]);
      const penalty = this.scorePenalty(candidate);
      if (penalty < bestPenalty) {
        bestPenalty = penalty;
        bestMask = mask;
        bestMatrix = candidate;
      }
    }

    void bestMask;
    return bestMatrix;
  }

  toSvg(text: string, quietZone = 4): string {
    const matrix = this.encodeMatrix(text);
    const size = matrix.length;
    const full = size + quietZone * 2;
    const paths: string[] = [];

    for (let y = 0; y < size; y++) {
      let x = 0;
      while (x < size) {
        if (!matrix[y][x]) { x++; continue; }
        const start = x;
        while (x < size && matrix[y][x]) x++;
        paths.push(`M${ start + quietZone },${ y + quietZone }h${ x - start }v1h-${ x - start }z`);
      }
    }

    return [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ full } ${ full }" shape-rendering="crispEdges" role="img" aria-label="Pairing QR code">`,
      `<rect width="${ full }" height="${ full }" fill="#ffffff"/>`,
      `<path d="${ paths.join('') }" fill="#0f172a"/>`,
      '</svg>',
    ].join('');
  }

  private pickVersion(byteLength: number): QrVersionSpec {
    for (const spec of VERSION_SPECS) {
      const countBits = spec.version >= 10 ? 16 : 8;
      const maxBytes = Math.floor((spec.dataCodewords * 8 - 4 - countBits) / 8);
      if (byteLength <= maxBytes) return spec;
    }
    throw new Error(`QR payload exceeds Version 10 capacity (${ byteLength } bytes)`);
  }

  private buildCodewords(bytes: Buffer, spec: QrVersionSpec): Uint8Array {
    const bits: number[] = [];
    const pushBits = (value: number, width: number) => {
      for (let i = width - 1; i >= 0; i--) bits.push((value >>> i) & 1);
    };

    pushBits(0b0100, 4); // Byte mode
    pushBits(bytes.length, spec.version >= 10 ? 16 : 8);
    for (const b of bytes) pushBits(b, 8);

    const capacityBits = spec.dataCodewords * 8;
    const terminator = Math.min(4, capacityBits - bits.length);
    for (let i = 0; i < terminator; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const data = new Uint8Array(spec.dataCodewords);
    let idx = 0;
    for (let i = 0; i < bits.length; i += 8) {
      let val = 0;
      for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
      data[idx++] = val;
    }
    let padToggle = 0;
    while (idx < spec.dataCodewords) {
      data[idx++] = padToggle++ % 2 === 0 ? 0xec : 0x11;
    }

    return this.interleaveBlocks(data, spec);
  }

  private interleaveBlocks(data: Uint8Array, spec: QrVersionSpec): Uint8Array {
    const shortLen = Math.floor(spec.dataCodewords / spec.blocks);
    const numLong = spec.dataCodewords % spec.blocks;
    const numShort = spec.blocks - numLong;
    const dataBlocks: Uint8Array[] = [];
    const ecBlocks: Uint8Array[] = [];
    let offset = 0;

    for (let b = 0; b < spec.blocks; b++) {
      const len = b < numShort ? shortLen : shortLen + 1;
      const slice = data.subarray(offset, offset + len);
      offset += len;
      dataBlocks.push(slice);
      ecBlocks.push(this.reedSolomon(slice, spec.ecPerBlock));
    }

    const total = spec.dataCodewords + spec.blocks * spec.ecPerBlock;
    const result = new Uint8Array(total);
    let out = 0;
    const maxDataLen = shortLen + (numLong > 0 ? 1 : 0);
    for (let i = 0; i < maxDataLen; i++) {
      for (const block of dataBlocks) {
        if (i < block.length) result[out++] = block[i];
      }
    }
    for (let i = 0; i < spec.ecPerBlock; i++) {
      for (const ec of ecBlocks) result[out++] = ec[i];
    }
    return result;
  }

  private reedSolomon(data: Uint8Array, ecCount: number): Uint8Array {
    let poly = new Uint8Array([1]);
    for (let i = 0; i < ecCount; i++) {
      const next = new Uint8Array(poly.length + 1);
      const factor = this.gfExp[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= this.gfMul(poly[j], factor);
      }
      poly = next;
    }
    const rem = new Uint8Array(ecCount);
    for (const byte of data) {
      const factor = byte ^ rem[0];
      rem.copyWithin(0, 1);
      rem[ecCount - 1] = 0;
      if (factor !== 0) {
        for (let i = 0; i < ecCount; i++) rem[i] ^= this.gfMul(poly[i + 1], factor);
      }
    }
    return rem;
  }

  private gfMul(a: number, b: number): number {
    if (a === 0 || b === 0) return 0;
    return this.gfExp[this.gfLog[a] + this.gfLog[b]];
  }

  private buildBaseMatrix(spec: QrVersionSpec, size: number): { modules: boolean[][]; isFunction: boolean[][] } {
    const modules = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
    const isFunction = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
    const setFn = (x: number, y: number, dark: boolean) => {
      if (x < 0 || y < 0 || x >= size || y >= size) return;
      modules[y][x] = dark;
      isFunction[y][x] = true;
    };

    const drawFinder = (cx: number, cy: number) => {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFn(cx + dx, cy + dy, dist !== 2 && dist !== 4);
        }
      }
    };
    drawFinder(3, 3);
    drawFinder(size - 4, 3);
    drawFinder(3, size - 4);

    for (let i = 0; i < size; i++) {
      if (!isFunction[6][i]) setFn(i, 6, i % 2 === 0);
      if (!isFunction[i][6]) setFn(6, i, i % 2 === 0);
    }

    for (const cy of spec.alignments) {
      for (const cx of spec.alignments) {
        if (isFunction[cy][cx]) continue;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            setFn(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
          }
        }
      }
    }

    // Reserve format areas + dark module.
    for (let i = 0; i <= 8; i++) {
      if (i !== 6) {
        setFn(8, i, false);
        setFn(i, 8, false);
      }
    }
    for (let i = size - 8; i < size; i++) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
    setFn(8, size - 8, true);

    const vBits = VERSION_BITS[spec.version];
    if (vBits !== undefined) {
      for (let i = 0; i < 18; i++) {
        const dark = ((vBits >>> i) & 1) === 1;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setFn(a, b, dark);
        setFn(b, a, dark);
      }
    }

    return { modules, isFunction };
  }

  private placeDataBits(modules: boolean[][], isFunction: boolean[][], codewords: Uint8Array): void {
    const size = modules.length;
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let upward = true;

    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < size; step++) {
        const y = upward ? size - 1 - step : step;
        for (let col = 0; col < 2; col++) {
          const x = right - col;
          if (isFunction[y][x]) continue;
          let dark = false;
          if (bitIdx < totalBits) {
            dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
            bitIdx++;
          }
          modules[y][x] = dark;
        }
      }
      upward = !upward;
    }
  }

  private applyMask(modules: boolean[][], isFunction: boolean[][], mask: number): void {
    const size = modules.length;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (isFunction[y][x]) continue;
        let invert = false;
        switch (mask) {
        case 0: invert = (x + y) % 2 === 0; break;
        case 1: invert = y % 2 === 0; break;
        case 2: invert = x % 3 === 0; break;
        case 3: invert = (x + y) % 3 === 0; break;
        case 4: invert = (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0; break;
        case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break;
        case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
        case 7: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
        }
        if (invert) modules[y][x] = !modules[y][x];
      }
    }
  }

  private drawFormatBits(modules: boolean[][], bits: number): void {
    const size = modules.length;
    const bit = (i: number) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) modules[i][8] = bit(i);
    modules[7][8] = bit(6);
    modules[8][8] = bit(7);
    modules[8][7] = bit(8);
    for (let i = 9; i < 15; i++) modules[8][14 - i] = bit(i);

    for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = bit(i);
    for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = bit(i);
    modules[size - 8][8] = true;
  }

  private scorePenalty(modules: boolean[][]): number {
    const size = modules.length;
    let penalty = 0;
    for (let y = 0; y < size; y++) {
      let runLen = 1;
      for (let x = 1; x < size; x++) {
        if (modules[y][x] === modules[y][x - 1]) runLen++;
        else { if (runLen >= 5) penalty += 3 + (runLen - 5); runLen = 1; }
      }
      if (runLen >= 5) penalty += 3 + (runLen - 5);
    }
    for (let x = 0; x < size; x++) {
      let runLen = 1;
      for (let y = 1; y < size; y++) {
        if (modules[y][x] === modules[y - 1][x]) runLen++;
        else { if (runLen >= 5) penalty += 3 + (runLen - 5); runLen = 1; }
      }
      if (runLen >= 5) penalty += 3 + (runLen - 5);
    }
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const c = modules[y][x];
        if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) penalty += 3;
      }
    }
    return penalty;
  }
}

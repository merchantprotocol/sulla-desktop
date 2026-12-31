// SPDX-License-Identifier: GPL-2.0-or-later

/** Deterministic large CSV for B12, built at test time instead of committing megabytes. */
export class SeededCsvGenerator {
  private state: number;

  constructor(seed = 20261230) {
    this.state = seed >>> 0;
  }

  generate(rows = 50_000): Buffer {
    const lines = ['id,zip,account,name,amount,date,note'];

    for (let row = 1; row < rows; row++) {
      const note = this.next(10) === 0 ? '"a, ""quoted""\nnote"' : `note ${ this.next(1000) }`;

      lines.push([
        row,
        String(this.next(100_000)).padStart(5, '0'),
        `4111${ String(this.next(1_000_000_000_000)).padStart(12, '0') }`,
        `name ${ this.next(5000) }`,
        (this.next(1_000_000) / 100).toFixed(2),
        `2026-${ String(1 + this.next(12)).padStart(2, '0') }-${ String(1 + this.next(28)).padStart(2, '0') }`,
        note,
      ].join(','));
    }

    return Buffer.from(`${ lines.join('\r\n') }\r\n`, 'utf8');
  }

  /** mulberry32 */
  private next(bound: number): number {
    let t = this.state = (this.state + 0x6D2B79F5) >>> 0;

    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return Math.floor(((t ^ (t >>> 14)) >>> 0) / 4294967296 * bound);
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * The slice of semver the plugin manifest needs, with no dependencies so the SDK
 * ships standalone. Versions are strict `MAJOR.MINOR.PATCH[-pre][+build]`. Ranges
 * support `||`, space-separated comparators (`>=`, `>`, `<=`, `<`, `=`), `^`, `~`,
 * x-ranges (`1.x`, `1.2.*`, `*`) and exact versions. Hyphen ranges are rejected.
 */
export class Semver {
  private static readonly VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
  private static readonly PARTIAL = /^(\^|~|>=|<=|>|<|=)?v?(\*|x|X|0|[1-9]\d*)(?:\.(\*|x|X|0|[1-9]\d*))?(?:\.(\*|x|X|0|[1-9]\d*))?$/;

  isValidVersion(value: string): boolean {
    return typeof value === 'string' && Semver.VERSION.test(value);
  }

  isValidRange(range: string): boolean {
    return this.parseRange(range) !== null;
  }

  /** True when `version` is inside `range`. Prerelease versions never match (as in npm semver by default). */
  satisfies(version: string, range: string): boolean {
    const parsed = this.parseRange(range);
    const match = Semver.VERSION.exec(version);
    if (!parsed || !match || match[4]) return false;
    const v: Triple = [Number(match[1]), Number(match[2]), Number(match[3])];
    return parsed.some(set => set.every(comparator => comparator.test(v)));
  }

  private parseRange(range: string): Comparator[][] | null {
    if (typeof range !== 'string' || !range.trim() || range.length > 256) return null;
    const sets: Comparator[][] = [];
    for (const alternative of range.split('||')) {
      const parts = alternative.trim().split(/\s+/).filter(Boolean);
      if (!parts.length) return null;
      const set: Comparator[] = [];
      for (const part of parts) {
        const comparators = this.parseComparator(part);
        if (!comparators) return null;
        set.push(...comparators);
      }
      sets.push(set);
    }
    return sets;
  }

  private parseComparator(text: string): Comparator[] | null {
    const match = Semver.PARTIAL.exec(text);
    if (!match) return null;
    const operator = match[1] ?? '';
    const wild = (part: string | undefined) => part === undefined || part === '*' || part === 'x' || part === 'X';
    const nums = [match[2], match[3], match[4]];
    const firstWild = nums.findIndex(wild);
    if (firstWild !== -1 && nums.slice(firstWild).some(part => !wild(part))) return null;
    const [major, minor, patch] = nums.map(part => (wild(part) ? 0 : Number(part)));
    const precision = firstWild === -1 ? 3 : firstWild;

    if (precision === 0) return operator === '<' || operator === '>' ? [new Comparator('<', [0, 0, 0])] : [];

    const base: Triple = [major, minor, patch];
    const upper = (index: number): Triple => (index === 0 ? [major + 1, 0, 0] : index === 1 ? [major, minor + 1, 0] : [major, minor, patch + 1]);

    switch (operator) {
    case '^': {
      const bump = major > 0 || precision === 1 ? 0 : minor > 0 || precision === 2 ? 1 : 2;
      return [new Comparator('>=', base), new Comparator('<', upper(bump))];
    }
    case '~':
      return [new Comparator('>=', base), new Comparator('<', upper(precision === 1 ? 0 : 1))];
    case '>=':
      return [new Comparator('>=', base)];
    case '<':
      return [new Comparator('<', base)];
    case '>':
      return precision === 3 ? [new Comparator('>', base)] : [new Comparator('>=', upper(precision - 1))];
    case '<=':
      return precision === 3 ? [new Comparator('<=', base)] : [new Comparator('<', upper(precision - 1))];
    default:
      return precision === 3 ? [new Comparator('=', base)] : [new Comparator('>=', base), new Comparator('<', upper(precision - 1))];
    }
  }
}

type Triple = [number, number, number];

class Comparator {
  constructor(private readonly operator: '<' | '<=' | '>' | '>=' | '=', private readonly version: Triple) {}

  test(version: Triple): boolean {
    const order = this.compare(version, this.version);
    switch (this.operator) {
    case '<': return order < 0;
    case '<=': return order <= 0;
    case '>': return order > 0;
    case '>=': return order >= 0;
    default: return order === 0;
    }
  }

  private compare(a: Triple, b: Triple): number {
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
  }
}

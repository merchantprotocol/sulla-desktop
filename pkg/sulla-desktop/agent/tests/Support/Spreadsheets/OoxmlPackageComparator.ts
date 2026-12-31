// SPDX-License-Identifier: GPL-2.0-or-later
import path from 'node:path';

import { CanonicalXml, type XmlElement } from './CanonicalXml';
import { ZipPackageReader } from './ZipPackageReader';

export type PartPattern = string | RegExp;

export interface ChangedPart {
  part:             string;
  /** True when only XML spelling differs (attribute order, prefixes, indentation). */
  canonicallyEqual: boolean;
}

export interface AllowList {
  mayChange?:      PartPattern[];
  mayAdd?:         PartPattern[];
  mayRemove?:      PartPattern[];
  /** Parts that may be re-serialised but must mean exactly the same thing. */
  mayReserialize?: PartPattern[];
}

/** Part-level difference between two OOXML packages (content bytes, not zip compression). */
export class PackageComparison {
  constructor(
    readonly identical: string[],
    readonly changed: ChangedPart[],
    readonly added: string[],
    readonly removed: string[],
  ) {}

  violations(allow: AllowList = {}): string[] {
    const matches = (part: string, patterns: PartPattern[] = []) =>
      patterns.some(pattern => typeof pattern === 'string' ? pattern === part : pattern.test(part));

    return [
      ...this.removed.filter(part => !matches(part, allow.mayRemove)).map(part => `LOST ${ part }`),
      ...this.added.filter(part => !matches(part, allow.mayAdd)).map(part => `ADDED ${ part }`),
      ...this.changed
        .filter(({ part, canonicallyEqual }) => !matches(part, allow.mayChange) && !(canonicallyEqual && matches(part, allow.mayReserialize)))
        .map(({ part, canonicallyEqual }) => `CHANGED ${ part }${ canonicallyEqual ? ' (bytes only; XML is equivalent)' : '' }`),
    ];
  }

  /** With no allow-list this demands every part be byte-identical (the no-edit save, B10). */
  assertOnlyAllowed(allow: AllowList = {}): void {
    const violations = this.violations(allow);

    if (violations.length) throw new Error(`Round-trip changed more than allowed:\n  ${ violations.join('\n  ') }`);
  }
}

export interface CellSnapshot {
  value:   string | null;
  formula: string | null;
  style:   string;
}

export class OoxmlPackageComparator {
  private readonly zip = new ZipPackageReader();
  private readonly xml = new CanonicalXml();

  parts(data: Buffer): Map<string, Buffer> {
    return this.zip.read(data);
  }

  compare(before: Buffer, after: Buffer): PackageComparison {
    const source = this.parts(before);
    const saved = this.parts(after);
    const identical: string[] = [];
    const changed: ChangedPart[] = [];
    const removed: string[] = [];

    for (const [part, content] of source) {
      const next = saved.get(part);

      if (!next) removed.push(part);
      else if (content.equals(next)) identical.push(part);
      else changed.push({ part, canonicallyEqual: this.canonicallyEqual(part, content, next) });
    }
    const added = [...saved.keys()].filter(part => !source.has(part));

    return new PackageComparison(identical.sort(), changed, added.sort(), removed.sort());
  }

  /**
   * For a part that is allowed to change: every top-level element (conditionalFormatting,
   * dataValidations, mergeCells, extLst, definedNames, ...) not listed must be unchanged.
   */
  changedElements(before: Buffer, after: Buffer, part: string): string[] {
    const group = (data: Buffer) => {
      const groups = new Map<string, string>();
      const root = this.root(data, part);

      for (const child of this.xml.elements(root)) {
        groups.set(child.local, (groups.get(child.local) ?? '') + this.xml.serialize(child));
      }

      return groups;
    };
    const source = group(before);
    const saved = group(after);

    return [...new Set([...source.keys(), ...saved.keys()])].filter(name => source.get(name) !== saved.get(name)).sort();
  }

  /** Cells of a worksheet with shared-string indexes resolved, so re-indexing is not a "change". */
  cells(data: Buffer, sheetPart: string): Map<string, CellSnapshot> {
    const parts = this.parts(data);
    const sharedPart = parts.get('xl/sharedStrings.xml');
    const shared = sharedPart ? this.xml.elements(this.xml.parse(sharedPart), 'si') : [];
    const sheetData = this.xml.elements(this.root(data, sheetPart), 'sheetData')[0];
    const cells = new Map<string, CellSnapshot>();

    for (const row of sheetData ? this.xml.elements(sheetData, 'row') : []) {
      for (const cell of this.xml.elements(row, 'c')) {
        const child = (name: string) => this.xml.elements(cell, name)[0];
        const type = cell.attributes.get('{}t') ?? 'n';
        const raw = child('v') ? this.xml.textOf(child('v')) : null;
        const formula = child('f');
        const rich = type === 's' ? shared[Number(raw)] : child('is');
        let value = raw === null ? null : `${ type }:${ raw }`;

        if (rich) value = `text:${ this.richText(rich) }`;
        cells.set(cell.attributes.get('{}r') ?? '', {
          value,
          formula: formula ? this.xml.serialize(formula) : null,
          style:   cell.attributes.get('{}s') ?? '0',
        });
      }
    }

    return cells;
  }

  /** Cell references whose value, formula or style differ. */
  changedCells(before: Buffer, after: Buffer, sheetPart: string): string[] {
    const source = this.cells(before, sheetPart);
    const saved = this.cells(after, sheetPart);
    const blank: CellSnapshot = { value: null, formula: null, style: '0' };

    return [...new Set([...source.keys(), ...saved.keys()])]
      .filter(ref => JSON.stringify(source.get(ref) ?? blank) !== JSON.stringify(saved.get(ref) ?? blank))
      .sort();
  }

  /** Broken relationship targets and untyped parts: what makes Excel "repair" a saved file. */
  integrityProblems(data: Buffer): string[] {
    const parts = this.parts(data);
    const types = parts.get('[Content_Types].xml');

    if (!types) return ['missing [Content_Types].xml'];
    const entries = this.xml.elements(this.xml.parse(types));
    const extensions = new Set(entries.filter(e => e.local === 'Default').map(e => e.attributes.get('{}Extension')!.toLowerCase()));
    const overrides = new Set(entries.filter(e => e.local === 'Override').map(e => e.attributes.get('{}PartName')!.replace(/^\//, '')));
    const problems = [...parts.keys()]
      .filter(part => part !== '[Content_Types].xml' && !overrides.has(part) && !extensions.has(part.slice(part.lastIndexOf('.') + 1).toLowerCase()))
      .map(part => `no content type: ${ part }`);

    problems.push(...[...overrides].filter(part => !parts.has(part)).map(part => `content type for missing part: ${ part }`));
    for (const [rels, content] of parts) {
      if (!rels.endsWith('.rels')) continue;
      const base = path.posix.dirname(path.posix.dirname(rels));

      for (const rel of this.xml.elements(this.xml.parse(content), 'Relationship')) {
        if (rel.attributes.get('{}TargetMode') === 'External') continue;
        const target = rel.attributes.get('{}Target')!.split('#')[0];
        const resolved = target.startsWith('/') ? target.slice(1) : path.posix.join(base === '.' ? '' : base, target);

        if (target && target !== 'NULL' && !parts.has(resolved) && !parts.has(decodeURIComponent(resolved))) {
          problems.push(`${ rels } points at missing ${ resolved }`);
        }
      }
    }

    return problems;
  }

  private canonicallyEqual(part: string, before: Buffer, after: Buffer): boolean {
    // Legacy .vml is often not well-formed XML, so it is compared as bytes.
    if (!/\.(xml|rels)$/.test(part)) return false;

    return this.xml.serialize(this.xml.parse(before)) === this.xml.serialize(this.xml.parse(after));
  }

  private richText(item: XmlElement): string {
    const runs = this.xml.elements(item).filter(child => child.local === 't' || child.local === 'r');

    return JSON.stringify(runs.map(run => this.xml.serialize(run)));
  }

  private root(data: Buffer, part: string): XmlElement {
    const content = this.parts(data).get(part);

    if (!content) throw new Error(`Package has no part ${ part }`);

    return this.xml.parse(content);
  }
}

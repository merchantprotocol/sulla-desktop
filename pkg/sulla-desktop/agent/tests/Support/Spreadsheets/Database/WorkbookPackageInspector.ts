// SPDX-License-Identifier: GPL-2.0-or-later
import path from 'node:path';

import { OoxmlPackageComparator } from '../OoxmlPackageComparator';

/**
 * Reads what Excel itself reads from a saved .xlsx (sheet visibility, hidden columns, formulas),
 * straight from the package XML, independent of the product codec.
 */
export class WorkbookPackageInspector {
  constructor(private readonly comparator = new OoxmlPackageComparator()) {}

  /** Sheet name → state attribute ('visible' when absent, 'hidden', 'veryHidden'). */
  sheetStates(bytes: Buffer): Map<string, string> {
    const workbook = this.part(bytes, 'xl/workbook.xml');
    const states = new Map<string, string>();

    for (const [tag] of workbook.matchAll(/<(?:\w+:)?sheet\b[^>]*>/g)) {
      const name = this.decode(/\bname="([^"]*)"/.exec(tag)?.[1] ?? '');

      states.set(name, /\bstate="([^"]*)"/.exec(tag)?.[1] ?? 'visible');
    }

    return states;
  }

  /** True when a <col> entry marks this zero-based column hidden. */
  columnHidden(bytes: Buffer, sheetName: string, col: number): boolean {
    const xml = this.part(bytes, this.sheetPart(bytes, sheetName));

    return [...xml.matchAll(/<(?:\w+:)?col\b[^>]*>/g)].some(([tag]) => {
      const min = Number(/\bmin="(\d+)"/.exec(tag)?.[1]);
      const max = Number(/\bmax="(\d+)"/.exec(tag)?.[1]);
      const hidden = /\bhidden="([^"]*)"/.exec(tag)?.[1];

      return min <= col + 1 && col + 1 <= max && (hidden === '1' || hidden === 'true');
    });
  }

  /** Cell references on a sheet that carry a formula element. */
  formulaCells(bytes: Buffer, sheetName: string): string[] {
    const cells = this.comparator.cells(bytes, this.sheetPart(bytes, sheetName));

    return [...cells].filter(([, cell]) => cell.formula !== null).map(([ref]) => ref);
  }

  integrityProblems(bytes: Buffer): string[] {
    return this.comparator.integrityProblems(bytes);
  }

  sheetPart(bytes: Buffer, name: string): string {
    const workbook = this.part(bytes, 'xl/workbook.xml');
    const element = [...workbook.matchAll(/<(?:\w+:)?sheet\b[^>]*>/g)].map(m => m[0])
      .find(tag => this.decode(/\bname="([^"]*)"/.exec(tag)?.[1] ?? '') === name);

    if (!element) throw new Error(`Workbook has no sheet ${ name }`);
    const id = /\br:id="([^"]+)"/.exec(element)![1];
    const rels = this.part(bytes, 'xl/_rels/workbook.xml.rels');
    const relation = [...rels.matchAll(/<(?:\w+:)?Relationship\b[^>]*>/g)].map(m => m[0]).find(tag => tag.includes(`Id="${ id }"`))!;
    const target = /Target="([^"]+)"/.exec(relation)![1];

    return target.startsWith('/') ? target.slice(1) : path.posix.join('xl', target);
  }

  private part(bytes: Buffer, name: string): string {
    const content = this.comparator.parts(bytes).get(name);

    if (!content) throw new Error(`Package has no part ${ name }`);

    return content.toString('utf8');
  }

  private decode(text: string): string {
    return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { RoundTripAdapter } from './EngineRoundTripAdapter';
import type { BlockEdit, DocumentKind } from './RoundTripCorpus';

export class RoundTripHarness<Doc> {
  constructor(private readonly adapter: RoundTripAdapter<Doc>) {}

  async saveUnedited(bytes: Buffer, kind: DocumentKind): Promise<Buffer> {
    return Buffer.from(await this.adapter.serialize(await this.adapter.load(bytes, kind)));
  }

  async saveEdited(bytes: Buffer, kind: DocumentKind, edit: BlockEdit): Promise<Buffer> {
    const doc = await this.adapter.editBlock(await this.adapter.load(bytes, kind), edit);

    return Buffer.from(await this.adapter.serialize(doc));
  }

  /**
   * Returns what the saved file holds in place of `block`.
   * Throws when any byte before or after that block differs from the original.
   */
  editedBlock(original: Buffer, block: string, saved: Buffer): string {
    const start = original.indexOf(block, 0, 'utf8');
    const end = start + Buffer.byteLength(block);

    if (start < 0) throw new Error(`Block not found in the original: ${ JSON.stringify(block) }`);
    const tail = original.length - end;

    if (saved.length < start + tail || !saved.subarray(0, start).equals(original.subarray(0, start))) {
      throw new Error('Bytes before the edited block changed');
    }
    if (!saved.subarray(saved.length - tail).equals(original.subarray(end))) {
      throw new Error('Bytes after the edited block changed');
    }

    return saved.subarray(start, saved.length - tail).toString('utf8');
  }
}

/** Reads a GFM table as cells, so a cell edit may re-pad the table but must not change anything else in it. */
export class MarkdownTable {
  readonly eol: string;
  /** Header and body rows; the delimiter row is kept apart. */
  readonly rows: string[][];
  readonly alignment: string[];

  constructor(source: string) {
    this.eol = source.includes('\r\n') ? '\r\n' : '\n';
    const [header, delimiter = '', ...body] = source.split(this.eol);

    this.rows = [header, ...body].map(line => this.cells(line));
    this.alignment = this.cells(delimiter).map(cell => `${ cell.startsWith(':') ? ':' : '' }-${ cell.endsWith(':') ? ':' : '' }`);
  }

  private cells(line: string): string[] {
    return line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(cell => cell.trim());
  }
}

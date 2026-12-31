// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export type DocumentKind = 'markdown' | 'sulla' | 'text';

/** One user edit. `block` is the exact original source of the block being edited. */
export type BlockEdit =
  | { type: 'replaceWord'; block: string; word: string; replacement: string }
  | { type: 'toggleBold'; block: string; word: string }
  /** `row` 0 is the header, 1.. are body rows (the delimiter row is not counted). `column` is 0-based. */
  | { type: 'setTableCell'; block: string; row: number; column: number; text: string };

export interface Fixture {
  file:         string;
  about:        string;
  kind:         DocumentKind;
  features:     string[];
  eol:          'lf' | 'crlf' | 'mixed' | 'none';
  finalNewline: boolean;
  bom:          boolean;
  sha256:       string;
  edits:        BlockEdit[];
}

/** The synthetic documents in ../fixtures/roundtrip and what corpus.json records about each. */
export class RoundTripCorpus {
  private readonly directory = path.join(__dirname, '../fixtures/roundtrip');

  fixtures(): Fixture[] {
    return (JSON.parse(readFileSync(path.join(__dirname, 'corpus.json'), 'utf8')) as { fixtures: Fixture[] }).fixtures;
  }

  filesOnDisk(): string[] {
    return readdirSync(this.directory).sort();
  }

  bytes(fixture: Fixture): Buffer {
    return readFileSync(path.join(this.directory, fixture.file));
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Guards the round-trip corpus itself: if git, a formatter or an editor rewrites a fixture,
// the engine specs would be comparing against the wrong bytes and pass while files get reformatted.
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { RoundTripCorpus } from './RoundTripCorpus';

const corpus = new RoundTripCorpus();
const fixtures = corpus.fixtures();

// Story: Jonathon can open and save a document without its bytes changing, and keeps what the editor doesn't understand
// Asked: 2026-12-30 · Source: Feature Brief A (Easy document editing), criteria A7, A8, A9 and break-it charter
// Catches: a fixture silently normalised (line endings, trailing space, final newline, BOM) or a required construct dropped
describe('round-trip fidelity corpus', () => {
  it('lists exactly the files on disk', () => {
    expect(fixtures.map(fixture => fixture.file).sort()).toEqual(corpus.filesOnDisk());
  });

  it.each(fixtures)('$file is byte-for-byte as recorded', (fixture) => {
    const bytes = corpus.bytes(fixture);
    const text = bytes.toString('utf8');
    const crlf = text.split('\r\n').length - 1;
    const lf = text.split('\n').length - 1 - crlf;
    const eol = crlf && lf ? 'mixed' : crlf ? 'crlf' : lf ? 'lf' : 'none';

    expect(Buffer.from(text, 'utf8').equals(bytes)).toBe(true);
    expect({ eol, finalNewline: text.endsWith('\n'), bom: text.startsWith('\uFEFF') })
      .toEqual({ eol: fixture.eol, finalNewline: fixture.finalNewline, bom: fixture.bom });
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(fixture.sha256);
  });

  it('covers every construct A7/A8 must preserve', () => {
    const required = [
      'front-matter', 'crlf', 'mixed-eol', 'trailing-whitespace', 'no-final-newline', 'bom', 'empty', 'tabs',
      'setext-heading', 'atx-heading', 'bullet-star', 'bullet-dash', 'bullet-plus', 'loose-list', 'tight-list',
      'nested-list', 'ordered-list-odd-start', 'gfm-table', 'table-aligned', 'table-unaligned', 'escaped-pipe',
      'inline-code-in-cell', 'task-list', 'fence-backtick', 'fence-tilde', 'info-string', 'indented-code',
      'html-block', 'inline-html', 'html-comment', 'reference-link', 'reference-definition', 'autolink', 'footnote',
      'math', 'wiki-link', 'emoji-shortcode', 'hard-break-spaces', 'hard-break-backslash', 'escapes', 'nbsp',
      'unicode', 'rtl', 'emoji', 'long-line', 'sulla', 'plain-text',
    ];
    const covered = new Set(fixtures.flatMap(fixture => fixture.features));

    expect(required.filter(feature => !covered.has(feature))).toEqual([]);
  });

  it('gives every edit a block that occurs exactly once', () => {
    const ambiguous = fixtures.flatMap(fixture => fixture.edits
      .filter(edit => corpus.bytes(fixture).toString('utf8').split(edit.block).length !== 2)
      .map(edit => `${ fixture.file }: ${ edit.block }`));

    expect(ambiguous).toEqual([]);
  });
});

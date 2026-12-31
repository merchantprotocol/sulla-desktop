// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// TODO(Epic A engine): every spec here is skipped until EngineRoundTripAdapter is wired to the editor engine.
// A skipped run is not a pass: A7/A8 are unproven until these execute.
import { describe, expect, it } from 'vitest';

import { EngineRoundTripAdapter } from './EngineRoundTripAdapter';
import { RoundTripCorpus } from './RoundTripCorpus';
import { MarkdownTable, RoundTripHarness } from './RoundTripHarness';

import type { BlockEdit, Fixture } from './RoundTripCorpus';

const corpus = new RoundTripCorpus();
const fixtures = corpus.fixtures();
const harness = new RoundTripHarness(new EngineRoundTripAdapter());
const edits = <T extends BlockEdit['type']>(type: T) => fixtures.flatMap(fixture => fixture.edits
  .filter((edit): edit is Extract<BlockEdit, { type: T }> => edit.type === type)
  .map(edit => ({ file: fixture.file, fixture, edit })));
const saveEditedBlock = async(fixture: Fixture, edit: BlockEdit) => {
  const original = corpus.bytes(fixture);

  return harness.editedBlock(original, edit.block, await harness.saveEdited(original, fixture.kind, edit));
};

describe.skipIf(!EngineRoundTripAdapter.wired)('editor round trip', () => {
  // Story: Jonathon can open and save a file without editing it and the bytes on disk are unchanged
  // Asked: 2026-12-30 · Source: Feature Brief A, criteria A7, A8, A9
  // Catches: reformatting on save (markers, padding, line endings, final newline, BOM) or dropped unknown syntax
  it.each(fixtures)('saves $file unchanged when nothing was edited', async(fixture) => {
    const original = corpus.bytes(fixture);
    const saved = await harness.saveUnedited(original, fixture.kind);

    // Text first for a readable diff, then bytes for the actual requirement.
    expect(saved.toString('utf8')).toBe(original.toString('utf8'));
    expect(saved.equals(original)).toBe(true);
  });

  // Story: Jonathon can make one edit and the diff on disk touches only that part
  // Asked: 2026-12-30 · Source: Feature Brief A, criteria A7, A8
  // Catches: an edit that rewrites other blocks, or front matter, HTML, footnotes and unknown syntax lost on save
  it.each(edits('replaceWord'))('changes only the edited word in $file', async({ fixture, edit }) => {
    expect(await saveEditedBlock(fixture, edit)).toBe(edit.block.replace(edit.word, () => edit.replacement));
  });

  it.each(edits('toggleBold'))('changes only the bolded word in $file', async({ fixture, edit }) => {
    expect(await saveEditedBlock(fixture, edit)).toBe(edit.block.replace(edit.word, () => `**${ edit.word }**`));
  });

  it.each(edits('setTableCell'))('changes only the edited table in $file (row $edit.row, column $edit.column)', async({ fixture, edit }) => {
    const before = new MarkdownTable(edit.block);
    const after = new MarkdownTable(await saveEditedBlock(fixture, edit));
    const expected = before.rows.map(row => [...row]);

    expected[edit.row][edit.column] = edit.text;

    expect({ eol: after.eol, alignment: after.alignment, rows: after.rows })
      .toEqual({ eol: before.eol, alignment: before.alignment, rows: expected });
  });
});

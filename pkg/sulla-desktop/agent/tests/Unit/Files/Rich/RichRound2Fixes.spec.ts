// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';
import type { Mark, Node as ProseMirrorNode } from 'prosemirror-model';
import { RichEditorTestHarness } from '../../../../../pages/files/editor/rich/ui/RichEditorTestHarness';

const openEditors:RichEditorTestHarness[] = [];
const editor = (source:string):RichEditorTestHarness => {
  const instance = new RichEditorTestHarness(source).mount();
  openEditors.push(instance);
  return instance;
};
afterEach(() => openEditors.splice(0).forEach(instance => instance.destroy()));
const reopened = (source:string):RichEditorTestHarness => editor(source);

// Story: Jonathon can paste Google Docs HTML without false bold while keeping real structure and bold text.
// Asked: 2027-01-01 · Source: PR #5111 (R2-06).
// Catches: normal-weight Docs wrappers turning ordinary text strong or retaining arbitrary attributes.
it('R2-06 unwraps normal-weight Docs wrappers but keeps real bold and structure', () => {
  const instance = editor('Start\n');
  instance.caretAt('Start');
  expect(instance.paste({
    'text/plain':'Heading ordinary bold item link',
    'text/html':'<h2 id="junk" style="font-weight:400">Heading</h2><p style="font-weight:normal">ordinary <strong>bold</strong></p><ul><li style="font-weight:400">item <a href="https://example.com" id="junk">link</a></li></ul>',
  })).toBe(true);
  expect(instance.saved).toContain('## Heading');
  expect(instance.saved).toContain('ordinary **bold**');
  expect(instance.saved).toContain('- item [link](https://example.com/)');
  expect(instance.saved).not.toContain('junk');
  expect(reopened(instance.saved).topLevel().filter((node: ProseMirrorNode) => node.attrs.trailingPlaceholder !== true).map((node: ProseMirrorNode) => node.type.name)).toEqual(['paragraph', 'heading', 'paragraph', 'bulletList']);
});

// Story: Jonathon's inline Markdown marks stop at their closing delimiter so later typing stays plain.
// Asked: 2027-01-01 · Source: PR #5111 (R2-07).
// Catches: stored marks leaking into text after a matched bold, emphasis, or code span.
it('R2-07 clears stored marks after each inline Markdown match', () => {
  const instance = editor('');
  instance.type('a **bold** b _it_ c `cd` d ');
  expect(instance.saved).toBe('a **bold** b _it_ c `cd` d ');
  const paragraph = instance.topLevel()[0];
  expect(paragraph.childCount).toBe(7);
  expect(paragraph.child(0).text).toBe('a ');
  expect(paragraph.child(1).marks.map((mark: Mark) => mark.type.name)).toEqual(['strong']);
  expect(paragraph.child(2).text).toBe(' b ');
  expect(paragraph.child(3).marks.map((mark: Mark) => mark.type.name)).toEqual(['em']);
  expect(paragraph.child(4).text).toBe(' c ');
  expect(paragraph.child(5).marks.map((mark: Mark) => mark.type.name)).toEqual(['code']);
  expect(paragraph.child(6).text).toBe(' d ');
});

// Story: Jonathon can leave a code block after repeated blank lines without saving phantom code lines.
// Asked: 2027-01-01 · Source: PR #5111 (R2-14).
// Catches: trailing newlines consumed by exit remaining in the code block or creating extra paragraphs.
it('R2-14 trims all trailing code newlines when leaving the block', () => {
  const instance = editor('```\ncode\n```\n');
  instance.caretAt('code');
  instance.press('Enter');
  instance.type('line2');
  instance.press('Enter');
  instance.press('Enter');
  instance.type('out');
  expect(instance.saved).toBe('```\ncode\nline2\n```\nout\n');
  expect(reopened(instance.saved).topLevel().filter((node: ProseMirrorNode) => node.attrs.trailingPlaceholder !== true).map((node: ProseMirrorNode) => `${node.type.name}:${node.textContent}`)).toEqual(['codeBlock:code\nline2', 'paragraph:out']);
});

// Story: Jonathon can type a fenced-code language shortcut and preserve its language on save/reopen.
// Asked: 2027-01-01 · Source: PR #5111 (R2-15).
// Catches: conversion on the third backtick, lost fenceInfo, or an extra blank block.
it('R2-15 waits for Enter after a language shortcut and round-trips the code block', () => {
  const instance = editor('');
  instance.type('```js');
  expect(instance.topLevel()[0].type.name).toBe('paragraph');
  instance.press('Enter');
  const blocks = instance.topLevel().filter((node: ProseMirrorNode) => node.attrs.trailingPlaceholder !== true);
  expect(blocks).toHaveLength(1);
  expect(blocks[0].type.name).toBe('codeBlock');
  expect(blocks[0].attrs.fenceInfo).toBe('js');
  expect(blocks[0].textContent).toBe('');
  expect(instance.saved).toMatch(/^``` ?js\n```/);
  expect(reopened(instance.saved).topLevel()[0].attrs.fenceInfo).toBe('js');

  const bare = editor('');
  bare.type('```');
  bare.type(' ');
  expect(bare.topLevel()[0].type.name).toBe('codeBlock');
});

// Story: Jonathon can press Enter in a table cell to move to the same column in the next row without changing shape.
// Asked: 2027-01-01 · Source: PR #5115 (R2-01).
// Catches: block splitting, wrong-column caret movement, or a changed column count.
it('R2-01 Enter moves down one table row and typing changes only that cell', () => {
  const instance = editor('| A | B |\n| --- | --- |\n| Paper | 1 |\n| Pen | 2 |\n');
  instance.caretAt('Paper');
  expect(instance.press('Enter')).toBe(true);
  expect(instance.ancestry()[0]).toMatch(/cell/i);
  instance.type('X');
  expect(instance.saved).toContain('| PenX | 2 |');
  expect(instance.saved).not.toContain('| PaperX |');
  const table = reopened(instance.saved).topLevel().find((node: ProseMirrorNode) => node.type.name === 'table')!;
  expect(table.childCount).toBe(3);
  expect([...Array(table.childCount)].map((_, index) => table.child(index).childCount)).toEqual([2, 2, 2]);
});

// Story: Jonathon can use Shift-Enter and paste multiple lines in one table cell without corrupting GFM rows.
// Asked: 2027-01-01 · Source: PR #5113 and PR #5115 (R2-01).
// Catches: hard breaks serialized as table-breaking newlines or multiline paste creating new rows.
it('R2-01/R2- W2 stores table-cell hard breaks as <br> and reloads them in the same cell', () => {
  const instance = editor('| A | B |\n| --- | --- |\n| Paper | 1 |\n');
  instance.caretAt('Paper');
  instance.press('Enter', { shift:true });
  instance.type('X');
  expect(instance.saved).toContain('Paper<br>X');
  let table = reopened(instance.saved).topLevel().find((node: ProseMirrorNode) => node.type.name === 'table')!;
  const hardBreakCell = table.child(1).child(0);
  expect(hardBreakCell.childCount).toBe(3);
  expect(hardBreakCell.child(0).text).toBe('Paper');
  expect(hardBreakCell.child(1).type.name).toBe('hardBreak');
  expect(hardBreakCell.child(2).text).toBe('X');

  const pasted = editor('| A | B |\n| --- | --- |\n| old | 1 |\n');
  pasted.caretAt('old');
  pasted.paste({ 'text/plain':'first\nsecond' });
  expect(pasted.saved).toContain('first<br>second');
  table = reopened(pasted.saved).topLevel().find((node: ProseMirrorNode) => node.type.name === 'table')!;
  expect(table.childCount).toBe(2);
  expect(table.child(1).childCount).toBe(2);
  const pastedCell = table.child(1).child(0);
  expect(pastedCell.childCount).toBe(3);
  expect(pastedCell.child(0).text).toBe('first');
  expect(pastedCell.child(1).type.name).toBe('hardBreak');
  expect(pastedCell.child(2).text).toBe('second');
});

// Story: Jonathon can Tab out of the last table cell and type into the new row's first cell.
// Asked: 2027-01-01 · Source: PR #5115 (R2-11).
// Catches: the appended row selecting its second cell instead of its first.
it('R2-11 appending a table row places the caret in its first cell', () => {
  const instance = editor('| A | B |\n| --- | --- |\n| 1 | 2 |\n');
  instance.caretAt('2');
  expect(instance.press('Tab')).toBe(true);
  expect(instance.ancestry()[0]).toMatch(/cell/i);
  instance.type('new');
  const table = reopened(instance.saved).topLevel().find((node: ProseMirrorNode) => node.type.name === 'table')!;
  expect(table.childCount).toBe(3);
  expect(table.child(2).child(0).textContent).toBe('new');
  expect(table.child(2).child(1).textContent).toBe('');
});

// Story: Jonathon can delete the only column and remove the table while preserving surrounding paragraphs.
// Asked: 2027-01-01 · Source: PR #5115 (R2-16).
// Catches: a one-column delete no-op or loss of neighboring paragraphs.
it('R2-16 deleting the only table column removes only the table', () => {
  const instance = editor('Before\n\n| A |\n| --- |\n| value |\n\nAfter\n');
  instance.caretAt('value');
  instance.host.querySelector<HTMLButtonElement>('[aria-label="Delete column"]')!.click();
  expect(instance.saved).toBe('Before\n\nAfter\n');
  expect(reopened(instance.saved).topLevel().map((node: ProseMirrorNode) => node.textContent)).toEqual(['Before', 'After']);
});

// Story: Jonathon's code document does not change when ArrowDown is pressed at the end of a code block.
// Asked: 2027-01-01 · Source: round-two review regression.
// Catches: a trailing code block gaining a phantom newline when no following block exists.
it('keeps a trailing code block byte-identical on ArrowDown at its end', () => {
  const instance = editor('```\ncode\n```\n');
  instance.caretAt('code');
  const before = instance.saved;
  instance.press('ArrowDown');
  expect(instance.saved).toBe(before);
});

// Story: Jonathon can type a bold marker inside italic text without losing italic continuation.
// Asked: 2027-01-01 · Source: round-two review regression.
// Catches: the inline parser clearing the surrounding emphasis mark after a nested bold match.
it('keeps italic active after typing bold text inside italic text', () => {
  const instance = editor('');
  instance.type('_italic ');
  instance.type('**b**');
  instance.type(' still italic_');
  expect(instance.saved).toContain('_italic **b** still italic_');
  const paragraph = instance.topLevel()[0];
  expect(paragraph.child(paragraph.childCount - 1).marks.map((mark: Mark) => mark.type.name)).toContain('em');
});

// Story: Jonathon can type literal <br> text in a table cell without it becoming a hard break.
// Asked: 2027-01-01 · Source: round-two review regression.
// Catches: the table serializer treating user text as its own HTML hard-break token.
it('round-trips literal <br> typed in a table cell as text', () => {
  const instance = editor('| A | B |\n| --- | --- |\n| old | 1 |\n');
  instance.caretAt('old');
  instance.type('<br>');
  expect(instance.saved).toContain('old&lt;br&gt;');
  const table = reopened(instance.saved).topLevel().find((node: ProseMirrorNode) => node.type.name === 'table')!;
  expect(table.child(1).child(0).textContent).toBe('old<br>');
});

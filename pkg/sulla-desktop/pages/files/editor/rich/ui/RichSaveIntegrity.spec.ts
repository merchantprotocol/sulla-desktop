// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

// Story: whatever Jonathon types in the rich editor saves as Markdown that re-opens as the same document.
// Asked: 2026-12-31 (A14, A15, A16 · D2, D3, D7, D14) · Found by the Unit Test Engineer on epic PR #5015.
// Each test performs one real keyboard/toolbar action, asserts the exact saved Markdown, then re-opens
// the saved file with the editor's own parser and asserts the structure is what was on screen.
// A save that re-opens as a different document (merged paragraphs, a heading, lost text) is data loss.

import { afterEach, describe, expect, it } from 'vitest';

import { RichEditorTestHarness } from './RichEditorTestHarness';

class SaveIntegritySuite {
  private readonly open:RichEditorTestHarness[] = [];

  editor(source:string):RichEditorTestHarness {
    const harness = new RichEditorTestHarness(source).mount();
    this.open.push(harness);
    return harness;
  }

  /** Top-level blocks as `type:text`, ignoring the editor-only trailing line. */
  structure(harness:RichEditorTestHarness):string[] {
    return harness.topLevel()
      .filter(node => node.attrs.trailingPlaceholder !== true)
      .map(node => `${ node.type.name }:${ node.textContent }`);
  }

  reopened(saved:string):string[] { return this.structure(this.editor(saved)); }

  destroyAll():void { this.open.splice(0).forEach(harness => harness.destroy()); }
}

const suite = new SaveIntegritySuite();

afterEach(() => suite.destroyAll());

describe('rich editor saves re-open as the same document', () => {
  // Bug (a) · D3 — risk: data loss. Backspace at the start of a list item un-lists it; its text must stay in the file.
  it('(a) Backspace at the start of a list item keeps the item text in the saved file', () => {
    const editor = suite.editor('- one\n- two\n');
    editor.caretAt('two', true);

    editor.press('Backspace');

    expect(suite.structure(editor)).toEqual(['bulletList:one', 'paragraph:two']);
    expect(editor.saved).toBe('- one\n\ntwo\n');
    expect(suite.reopened(editor.saved)).toEqual(['bulletList:one', 'paragraph:two']);
  });

  // Bug (b) · D7 — risk: data corruption. Enter inside a fenced code block adds exactly one newline.
  it('(b) Enter inside a fenced code block saves exactly one new line', () => {
    const editor = suite.editor('```\ncode\n```\n');
    editor.caretAt('code');

    editor.press('Enter');
    editor.type('more');

    expect(suite.structure(editor)).toEqual(['codeBlock:code\nmore']);
    expect(editor.saved).toBe('```\ncode\nmore\n```\n');
    expect(suite.reopened(editor.saved)).toEqual(['codeBlock:code\nmore']);
  });

  // Bug (c) · D14 — risk: data corruption. A divider after a paragraph must not save as a setext heading underline.
  it('(c) a divider inserted after a paragraph saves as a divider, not a heading', () => {
    const editor = suite.editor('Alpha\n\nBeta\n\nGamma\n');
    editor.caretAt('Alpha');

    editor.session.execute('divider');

    expect(suite.structure(editor)).toEqual(['paragraph:Alpha', 'horizontalRule:', 'paragraph:Beta', 'paragraph:Gamma']);
    expect(editor.saved).toBe('Alpha\n\n---\n\nBeta\n\nGamma\n');
    expect(suite.reopened(editor.saved)).toEqual(['paragraph:Alpha', 'horizontalRule:', 'paragraph:Beta', 'paragraph:Gamma']);
  });

  // Bug (d) · D2 / A15 — risk: data loss. The line typed after leaving a list must not become a lazy continuation.
  it('(d) text typed after leaving a list with Enter saves as its own paragraph', () => {
    const editor = suite.editor('- one\n- two\n');
    editor.caretAt('two');

    editor.press('Enter');
    editor.press('Enter');
    editor.type('para');

    expect(suite.structure(editor)).toEqual(['bulletList:onetwo', 'paragraph:para']);
    expect(editor.saved).toBe('- one\n- two\n\npara\n');
    expect(suite.reopened(editor.saved)).toEqual(['bulletList:onetwo', 'paragraph:para']);
  });

  // Bug (d) · D7 — risk: data loss. The line typed after leaving a quote must not be re-read as part of the quote.
  it('(d) text typed after leaving a quote with Enter saves as its own paragraph', () => {
    const editor = suite.editor('> quote\n');
    editor.caretAt('quote');

    editor.press('Enter');
    editor.press('Enter');
    editor.type('out');

    expect(suite.structure(editor)).toEqual(['blockquote:quote', 'paragraph:out']);
    expect(editor.saved).toBe('> quote\n\nout\n');
    expect(suite.reopened(editor.saved)).toEqual(['blockquote:quote', 'paragraph:out']);
  });

  // Bug (e) · core typing — risk: data loss. Enter at the end of a paragraph then typing makes a new paragraph on disk too.
  it('(e) Enter at the end of a paragraph then typing saves a separate paragraph', () => {
    const editor = suite.editor('Alpha\n\nBeta\n');
    editor.caretAt('Alpha');

    editor.press('Enter');
    editor.type('New');

    expect(suite.structure(editor)).toEqual(['paragraph:Alpha', 'paragraph:New', 'paragraph:Beta']);
    expect(editor.saved).toBe('Alpha\n\nNew\n\nBeta\n');
    expect(suite.reopened(editor.saved)).toEqual(['paragraph:Alpha', 'paragraph:New', 'paragraph:Beta']);
  });

  // Bug (e) · mid-document insert — risk: data loss. A paragraph block inserted between paragraphs re-opens on its own.
  it('(e) a paragraph inserted between two paragraphs saves as its own paragraph', () => {
    const editor = suite.editor('Alpha\n\nBeta\n');
    const position = editor.view.state.doc.firstChild!.nodeSize;
    editor.engine.markDirty(position, position);

    editor.view.dispatch(editor.view.state.tr.insert(position, editor.view.state.schema.nodes.paragraph.create(null, editor.view.state.schema.text('New'))));

    expect(editor.saved).toBe('Alpha\n\nNew\n\nBeta\n');
    expect(suite.reopened(editor.saved)).toEqual(['paragraph:Alpha', 'paragraph:New', 'paragraph:Beta']);
  });

  // Bug (f) · D14 / A14 — risk: data loss. A table inserted after a paragraph must re-open as a table.
  it('(f) a table inserted after the last paragraph saves as a real table', () => {
    const editor = suite.editor('Alpha\n\nBeta\n');
    editor.caretAt('Beta');

    editor.session.execute('table');
    editor.type('cell');

    expect(suite.structure(editor)).toEqual(['paragraph:Alpha', 'paragraph:Beta', 'table:cell']);
    expect(editor.saved.startsWith('Alpha\n\nBeta\n\n|')).toBe(true);
    expect(suite.reopened(editor.saved)).toEqual(['paragraph:Alpha', 'paragraph:Beta', 'table:cell']);
  });

  // Bug (f) · D14 — risk: data loss. A table inserted mid-document keeps both itself and the paragraph after it.
  it('(f) a table inserted between two paragraphs saves as a real table', () => {
    const editor = suite.editor('Alpha\n\nBeta\n');
    editor.caretAt('Alpha');

    editor.session.execute('table');
    editor.type('cell');

    expect(suite.structure(editor)).toEqual(['paragraph:Alpha', 'table:cell', 'paragraph:Beta']);
    expect(editor.saved.startsWith('Alpha\n\n|')).toBe(true);
    expect(suite.reopened(editor.saved)).toEqual(['paragraph:Alpha', 'table:cell', 'paragraph:Beta']);
  });

  // Bug (g) · D8 — risk: data corruption. Typing "- " / "> " at the start of an existing last line must not duplicate it.
  it.each([
    { typed:'- ',  saved:'Intro\n\n- x\n',     structure:['paragraph:Intro', 'bulletList:x'] },
    { typed:'1. ', saved:'Intro\n\n1. x\n',    structure:['paragraph:Intro', 'orderedList:x'] },
    { typed:'[] ', saved:'Intro\n\n- [ ] x\n', structure:['paragraph:Intro', 'bulletList:x'] },
    { typed:'> ',  saved:'Intro\n\n> x\n',     structure:['paragraph:Intro', 'blockquote:x'] },
  ])('(g) typing "$typed" before an existing last line converts it without duplicating the text', ({ typed, saved, structure }) => {
    const editor = suite.editor('Intro\n\nx\n');
    editor.caretAt('x', true);

    editor.type(typed);

    expect(suite.structure(editor)).toEqual(structure);
    expect(editor.saved).toBe(saved);
    expect(suite.reopened(editor.saved)).toEqual(structure);
  });
});

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

// Story: tables in documents stay out of the way and never trap the caret (A13, A14), and saving never
// rewrites what Jonathon did not touch. Asked: 2026-12-31 by Jonathon from live use.
// Source: Memory/sulla/files-editing/ACCEPTANCE.md A13, A14 + review fixes on epic PR #5015.

import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { TextSelection } from 'prosemirror-state';
import { afterEach, describe, expect, it } from 'vitest';

import { ActiveTableTracker } from './ActiveTableTracker';
import { RichEditorTestHarness } from './RichEditorTestHarness';

class TablePolishSuite {
  static readonly table = '| A | B |\n| --- | --- |\n| 1 | 2 |\n';
  static readonly otherTable = '| C | D |\n| --- | --- |\n| 3 | 4 |\n';
  private readonly open:RichEditorTestHarness[] = [];

  editor(source:string, readOnly = false):RichEditorTestHarness {
    const harness = new RichEditorTestHarness(source, readOnly).mount();
    this.open.push(harness);
    return harness;
  }

  /** For each table on screen: is it the active one, and how many control buttons are mounted. */
  tableControls(editor:RichEditorTestHarness):Array<{ active:boolean; buttons:number }> {
    return Array.from(editor.host.querySelectorAll<HTMLElement>('.rich-table-wrap')).map(wrap => ({
      active: wrap.classList.contains(ActiveTableTracker.activeClass),
      buttons:wrap.querySelectorAll('.rich-table-controls-host button').length,
    }));
  }

  lastBlock(editor:RichEditorTestHarness):ProseMirrorNode { return editor.view.state.doc.lastChild!; }

  caretInLastBlock(editor:RichEditorTestHarness):void {
    const doc = editor.view.state.doc;
    editor.view.dispatch(editor.view.state.tr.setSelection(TextSelection.create(doc, doc.content.size - 1)));
  }

  reopened(saved:string):string[] {
    return this.editor(saved).topLevel()
      .filter(node => node.attrs.trailingPlaceholder !== true)
      .map(node => `${ node.type.name }:${ node.textContent }`);
  }

  destroyAll():void { this.open.splice(0).forEach(harness => harness.destroy()); }
}

const suite = new TablePolishSuite();
const { table, otherTable } = TablePolishSuite;

afterEach(() => suite.destroyAll());

describe('A13 · table controls only for the active table', () => {
  // risk: data accuracy of the UI contract — only the table holding the caret is marked active (controls visible).
  it('A13 with two tables only the table holding the caret is active', () => {
    const editor = suite.editor(`${ table }\nBetween\n\n${ otherTable }`);

    editor.caretAt('Between');
    expect(suite.tableControls(editor).map(control => control.active)).toEqual([false, false]);
    editor.caretAt('C');
    expect(suite.tableControls(editor).map(control => control.active)).toEqual([false, true]);
    editor.caretAt('A');
    expect(suite.tableControls(editor).map(control => control.active)).toEqual([true, false]);
  });

  // risk: permissions — a read-only document shows no table controls at all, even with the caret in a table.
  it('A13 read-only documents mount no table controls and mark no table active', () => {
    const editor = suite.editor(table, true);
    editor.caretAt('A');

    expect(suite.tableControls(editor)).toEqual([{ active:false, buttons:0 }]);
  });

  // risk: permissions — switching an open document to read-only removes the controls it was showing.
  it('A13 switching to read-only removes controls from the active table', () => {
    const editor = suite.editor(table);
    editor.caretAt('A');
    expect(suite.tableControls(editor)[0].buttons).toBeGreaterThan(0);

    editor.session.setReadOnly(true);
    editor.caretAt('B');

    expect(suite.tableControls(editor)).toEqual([{ active:false, buttons:0 }]);
  });
});

describe('A14 · there is always an editable line after a trailing table, code block or divider', () => {
  const trailing:Array<{ name:string; source:string }> = [
    { name:'a table',      source:table },
    { name:'a code block', source:'Intro\n\n```ts\nconst a = 1;\n```\n' },
    { name:'a divider',    source:'Intro\n\n---\n' },
  ];

  // risk: trapped caret — the document ends with an empty editable paragraph after the structural block.
  it.each(trailing)('A14 a document ending in $name gets an empty editable line after it', ({ source }) => {
    const editor = suite.editor(source);
    const last = suite.lastBlock(editor);

    expect(last.type.name).toBe('paragraph');
    expect(last.content.size).toBe(0);
    expect(last.attrs.trailingPlaceholder).toBe(true);
  });

  const untouched:Array<{ name:string; source:string }> = [
    { name:'only a table',                  source:table },
    { name:'only a table, no final newline', source:table.trimEnd() },
    { name:'a table at the top',            source:`${ table }\nAfter the table.\n` },
    { name:'a table at the bottom',         source:`Before the table.\n\n${ table }` },
    { name:'two tables back to back',       source:`${ table }\n${ otherTable }` },
    { name:'a trailing code block',         source:'```\nx\n```' },
    { name:'a trailing divider',            source:'Para\n\n---' },
  ];

  // risk: data integrity — open + save with no edits must be byte-identical; the editor-only line is never written.
  it.each(untouched)('A14 open and save of $name is byte-identical (sha256)', ({ source }) => {
    const editor = suite.editor(source);
    const expected = RichEditorTestHarness.sha256(source);

    expect(RichEditorTestHarness.sha256(editor.engine.serialize(editor.view.state))).toBe(expected);
    expect(RichEditorTestHarness.sha256(editor.saved)).toBe(expected);
    expect(editor.callbacks.changes).toEqual([]);
  });

  // risk: data integrity — editing a cell must not write the untouched placeholder line as stray blank lines.
  it('A14 editing a cell of a trailing table does not add blank lines at the end of the file', () => {
    const editor = suite.editor(table);
    editor.caretAt('2');

    editor.type('0');

    expect(editor.saved).toBe('| A | B |\n| --- | --- |\n| 1 | 20 |\n');
  });

  // risk: data loss — text typed in the line below a trailing table persists as its own paragraph.
  it('A14 typing in the line below a trailing table persists', () => {
    const editor = suite.editor(table);
    suite.caretInLastBlock(editor);

    editor.type('below');

    expect(editor.saved).toBe(`${ table }\nbelow\n`);
    expect(suite.reopened(editor.saved)).toEqual(['table:AB12', 'paragraph:below']);
  });

  // risk: trapped caret — ArrowDown from the last cell lands in the line below, and typing persists.
  it('A14 ArrowDown from the last cell moves into the line below the table', () => {
    const editor = suite.editor(table);
    editor.caretAt('2');

    expect(editor.press('ArrowDown')).toBe(true);
    editor.type('below');

    expect(editor.saved).toBe(`${ table }\nbelow\n`);
  });

  // risk: trapped caret — Enter at the end of the last cell lands in the line below instead of splitting the cell.
  it('A14 Enter from the last cell moves into the line below the table', () => {
    const editor = suite.editor(table);
    editor.caretAt('2');

    expect(editor.press('Enter')).toBe(true);
    editor.type('below');

    expect(editor.saved).toBe(`${ table }\nbelow\n`);
  });

  // risk: data integrity — undo after typing below the table restores the exact original bytes.
  it('A14 undo after typing below the table restores the original bytes', () => {
    const editor = suite.editor(table);
    editor.caretAt('2');
    editor.press('ArrowDown');
    editor.type('below');

    editor.undo();

    expect(RichEditorTestHarness.sha256(editor.saved)).toBe(RichEditorTestHarness.sha256(table));
  });

  // risk: trapped caret — between two back-to-back tables there is an editable line, and typing there persists between them.
  it('A14 typing between two back-to-back tables saves a paragraph between them', () => {
    const editor = suite.editor(`${ table }\n${ otherTable }`);
    let between = -1;
    editor.view.state.doc.forEach((node, position) => {
      if (between < 0 && node.attrs.trailingPlaceholder === true) between = position;
    });
    editor.view.dispatch(editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, between + 1)));

    editor.type('mid');

    expect(editor.saved).toBe(`${ table }\nmid\n\n${ otherTable }`);
  });
});

describe('Saving a block inserted mid-document (review fix on epic #5015)', () => {
  /** Inserts a block exactly between the first and second top-level blocks, the way a NodeView/slash insert does. */
  const insertAfterFirstBlock = (editor:RichEditorTestHarness, create:(editor:RichEditorTestHarness) => ProseMirrorNode) => {
    const position = editor.view.state.doc.firstChild!.nodeSize;
    editor.engine.markDirty(position, position);
    editor.view.dispatch(editor.view.state.tr.insert(position, create(editor)));
  };

  // risk: data integrity — a mid-document insert adds only its own line(s); no extra blank line before the next block.
  it('a heading inserted mid-document gains no extra blank line', () => {
    const editor = suite.editor('Alpha\n\nBeta\n');

    insertAfterFirstBlock(editor, ({ view }) => view.state.schema.nodes.heading.create({ level:1 }, view.state.schema.text('New')));

    expect(editor.saved).toBe('Alpha\n\n# New\nBeta\n');
    expect(suite.reopened(editor.saved)).toEqual(['paragraph:Alpha', 'heading:New', 'paragraph:Beta']);
  });

  // risk: data integrity — a mid-document code block insert keeps every surrounding byte unchanged.
  it('a code block inserted mid-document leaves the surrounding bytes unchanged', () => {
    const editor = suite.editor('Alpha\n\nBeta\n');

    insertAfterFirstBlock(editor, ({ view }) => view.state.schema.nodes.codeBlock.create({ fenced:true, fenceChar:'`', fenceLength:3, fenceInfo:'' }, view.state.schema.text('x')));

    expect(editor.saved).toBe('Alpha\n\n```\nx\n```\nBeta\n');
  });

  // risk: data integrity — only an end-of-document block gets the separator from the block before it.
  it('a block appended after a trailing table gets the blank-line separator', () => {
    const editor = suite.editor(table);
    const position = editor.view.state.doc.firstChild!.nodeSize;
    editor.engine.markDirty(position, position);

    editor.view.dispatch(editor.view.state.tr.insert(position, editor.view.state.schema.nodes.heading.create({ level:1 }, editor.view.state.schema.text('End'))));

    expect(editor.saved).toBe(`${ table }\n# End\n`);
  });


});

describe('Ordered list markers stay byte-exact (review fix on epic #5015)', () => {
  // risk: data integrity — editing one item of a lazily numbered list leaves the other markers as written.
  it('editing one item of a "1. 1. 1." list keeps the untouched markers', () => {
    const editor = suite.editor('1. one\n1. two\n1. three\n');
    editor.caretAt('two');

    editor.type('X');

    expect(editor.saved).toBe('1. one\n1. twoX\n1. three\n');
  });

  // risk: data integrity — zero-padded markers keep their padding when another item is edited.
  it('editing one item of a zero-padded "003." list keeps the untouched markers', () => {
    const editor = suite.editor('003. one\n004. two\n005. three\n');
    editor.caretAt('two');

    editor.type('X');

    expect(editor.saved).toBe('003. one\n004. twoX\n005. three\n');
  });

  // risk: data integrity — adding an item to a lazily numbered list must not renumber the untouched "1." items.
  it('adding an item to a "1. 1. 1." list keeps the untouched items as "1."', () => {
    const editor = suite.editor('1. one\n1. two\n1. three\n');
    editor.caretAt('one');

    editor.press('Enter');
    editor.type('new');

    expect(editor.saved.endsWith('\n1. two\n1. three\n')).toBe(true);
    expect(editor.saved.startsWith('1. one\n')).toBe(true);
  });

  // risk: data integrity — adding an item after a zero-padded list keeps the untouched items' padded markers.
  it('adding an item at the end of a zero-padded "003." list keeps the untouched markers', () => {
    const editor = suite.editor('003. one\n004. two\n005. three\n');
    editor.caretAt('three');

    editor.press('Enter');
    editor.type('four');

    expect(editor.saved.startsWith('003. one\n004. two\n')).toBe(true);
  });

  // risk: data integrity — Enter at the end of a zero-padded list writes the new marker with the same padding ("006.", not "6.").
  it('Enter at the end of a zero-padded "003." list writes the new item as "006."', () => {
    const editor = suite.editor('003. one\n004. two\n005. three\n');
    editor.caretAt('three');

    editor.press('Enter');
    editor.type('four');

    expect(editor.saved).toBe('003. one\n004. two\n005. three\n006. four\n');
  });

  // risk: data integrity — a correctly numbered list still renumbers after an item is added.
  it('adding an item to a correctly numbered list numbers it next', () => {
    const editor = suite.editor('1. one\n2. two\n');
    editor.caretAt('one');

    editor.press('Enter');
    editor.type('mid');

    expect(editor.saved).toBe('1. one\n2. mid\n3. two\n');
  });
});

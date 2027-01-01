// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

// Story: documents behave the way a Google Docs / Notion user expects at the keyboard (A15, A16 · D1-D17).
// Asked: 2026-12-31 by Jonathon · Source: Memory/sulla/files-editing/UX-EXPECTATIONS.md "Documents".
// Every test drives a real RichDocumentSession with real keydown / text-input / paste events and
// asserts on the Markdown a save writes. Where structure matters, the saved Markdown is re-opened
// with the editor's own parser, because a save that reloads as a different document is data loss.

import { mount, type VueWrapper } from '@vue/test-utils';
import { TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { afterEach, describe, expect, it, vi } from 'vitest';

import RichMarkdownEditingArea from '../../RichMarkdownEditingArea.vue';
import { JsdomLayoutShim, RichEditorTestHarness } from './RichEditorTestHarness';

class KeyboardUxSuite {
  private readonly open:RichEditorTestHarness[] = [];

  editor(source:string, readOnly = false):RichEditorTestHarness {
    const harness = new RichEditorTestHarness(source, readOnly).mount();
    this.open.push(harness);
    return harness;
  }

  /** Re-opens saved Markdown and describes its top-level blocks (ignoring the editor-only trailing line). */
  reopened(saved:string):string[] {
    const harness = this.editor(saved);
    return harness.topLevel()
      .filter(node => node.attrs.trailingPlaceholder !== true)
      .map(node => `${ node.type.name }:${ node.textContent }`);
  }

  destroyAll():void { this.open.splice(0).forEach(harness => harness.destroy()); }
}

const suite = new KeyboardUxSuite();

afterEach(() => suite.destroyAll());

describe('D1 / A15 · Enter in a non-empty list item continues the list', () => {
  // risk: data accuracy — Enter must create a sibling item of the same kind, saved as Markdown list syntax.
  it('D1 Enter in a bullet item creates the next bullet item', () => {
    const editor = suite.editor('- one\n- two\n');
    editor.caretAt('two');

    expect(editor.press('Enter')).toBe(true);
    editor.type('three');

    expect(editor.saved).toBe('- one\n- two\n- three\n');
    expect(editor.ancestry().slice(0, 3)).toEqual(['paragraph', 'listItem', 'bulletList']);
  });

  // risk: data accuracy — numbering continues from the previous item.
  it('D1 Enter in a numbered item creates the next numbered item', () => {
    const editor = suite.editor('1. one\n2. two\n');
    editor.caretAt('two');

    editor.press('Enter');
    editor.type('three');

    expect(editor.saved).toBe('1. one\n2. two\n3. three\n');
  });

  // risk: data accuracy — a new checklist item is a checklist item and starts unchecked even after a checked one.
  it('D1 Enter in a checked checklist item creates an unchecked checklist item', () => {
    const editor = suite.editor('- [x] one\n');
    editor.caretAt('one');

    editor.press('Enter');
    editor.type('two');

    expect(editor.saved).toBe('- [x] one\n- [ ] two\n');
  });
});

describe('D2 / A15 · Enter on an empty list item leaves the list', () => {
  // risk: data accuracy — an empty bullet becomes a normal paragraph, not another bullet.
  it('D2 Enter on an empty bullet item turns it into a normal line', () => {
    const editor = suite.editor('- one\n');
    editor.caretAt('one');

    editor.press('Enter');
    editor.press('Enter');

    expect(editor.ancestry()).toEqual(['paragraph']);
  });


  // risk: data accuracy — a nested empty item outdents exactly one level before leaving the list.
  it('D2 Enter on an empty nested item outdents one level first, then leaves the list', () => {
    const editor = suite.editor('- one\n  - two\n');
    editor.caretAt('two');

    editor.press('Enter');
    expect(editor.ancestry()).toEqual(['paragraph', 'listItem', 'bulletList', 'listItem', 'bulletList']);
    editor.press('Enter');
    expect(editor.ancestry()).toEqual(['paragraph', 'listItem', 'bulletList']);
    editor.press('Enter');
    expect(editor.ancestry()).toEqual(['paragraph']);
  });

  // risk: data accuracy — an empty checklist item also becomes a normal line.
  it('D2 Enter on an empty checklist item turns it into a normal line', () => {
    const editor = suite.editor('- [ ] one\n');
    editor.caretAt('one');

    editor.press('Enter');
    editor.press('Enter');

    expect(editor.ancestry()).toEqual(['paragraph']);
  });
});

describe('D3 · Backspace at the start of a list item', () => {

  // risk: data accuracy — a second Backspace joins the line with the line above.
  it('D3 a second Backspace joins the paragraph with the item above', () => {
    const editor = suite.editor('- one\n- two\n');
    editor.caretAt('two', true);

    editor.press('Backspace');
    editor.press('Backspace');

    expect(editor.saved).toBe('- onetwo\n');
  });
});

describe('D4 · Tab and Shift-Tab in list items', () => {
  // risk: data accuracy — Tab indents the item (and is consumed, so focus does not leave the editor).
  it('D4 Tab nests the item and Shift-Tab brings it back', () => {
    const editor = suite.editor('- one\n- two\n');
    editor.caretAt('two');

    expect(editor.press('Tab')).toBe(true);
    expect(editor.saved).toBe('- one\n  - two\n');
    expect(editor.press('Tab', { shift:true })).toBe(true);
    expect(editor.saved).toBe('- one\n- two\n');
  });
});

describe('D5 · Shift-Enter', () => {
  // risk: data accuracy — a soft line break stays in the same paragraph.
  it('D5 Shift-Enter inserts a line break inside the same paragraph', () => {
    const editor = suite.editor('Hello\n');
    editor.caretAt('Hello');

    expect(editor.press('Enter', { shift:true })).toBe(true);
    editor.type('next');

    expect(editor.topLevel().filter(node => node.attrs.trailingPlaceholder !== true)).toHaveLength(1);
    expect(suite.reopened(editor.saved)).toEqual(['paragraph:Hellonext']);
  });
});

describe('D6 · Enter in headings', () => {
  // risk: data accuracy — Enter at the end of a heading starts body text, not another heading.
  it('D6 Enter at the end of a heading starts a normal paragraph', () => {
    const editor = suite.editor('# Title\n');
    editor.caretAt('Title');

    editor.press('Enter');
    editor.type('body');

    expect(editor.ancestry()).toEqual(['paragraph']);
    expect(suite.reopened(editor.saved)).toEqual(['heading:Title', 'paragraph:body']);
  });

  // risk: data accuracy — Enter in the middle splits the heading text into two headings of the same level.
  it('D6 Enter in the middle of a heading splits it', () => {
    const editor = suite.editor('# Hello World\n');
    editor.caretAt('Hello ');

    editor.press('Enter');

    expect(suite.reopened(editor.saved)).toEqual(['heading:Hello', 'heading:World']);
  });
});

describe('D7 · Quotes and code blocks', () => {
  // risk: data accuracy — Enter on an empty quote line leaves the quote.
  it('D7 Enter on an empty quote line exits the quote', () => {
    const editor = suite.editor('> quote\n');
    editor.caretAt('quote');

    editor.press('Enter');
    editor.press('Enter');

    expect(editor.ancestry()).toEqual(['paragraph']);
  });



  // risk: trapped caret — Enter twice on the last line of a code block gets below it.
  it('D7 Enter on an empty last code line exits below the code block', () => {
    const editor = suite.editor('```\ncode\n```\n');
    editor.caretAt('code');

    editor.press('Enter');
    editor.press('Enter');
    editor.type('after');

    expect(editor.ancestry()).toEqual(['paragraph']);
    expect(suite.reopened(editor.saved)).toEqual(['codeBlock:code', 'paragraph:after']);
  });

  // risk: trapped caret — Mod-Enter from anywhere in a code block exits below it.
  it('D7 Mod-Enter exits a code block from the middle of its text', () => {
    const editor = suite.editor('```\ncode\n```\n');
    editor.caretAt('co');

    expect(editor.press('Enter', { mod:true })).toBe(true);
    editor.type('after');

    expect(editor.saved).toBe('```\ncode\n```\nafter\n');
  });
});

describe('D8 · Markdown typing shortcuts', () => {
  const blockShortcuts:Array<{ typed:string; ancestry:string[]; saved:string }> = [
    { typed:'# ',   ancestry:['heading'],                             saved:'# x' },
    { typed:'### ', ancestry:['heading'],                             saved:'### x' },
    { typed:'- ',   ancestry:['paragraph', 'listItem', 'bulletList'],  saved:'- x' },
    { typed:'* ',   ancestry:['paragraph', 'listItem', 'bulletList'],  saved:'* x' },
    { typed:'1. ',  ancestry:['paragraph', 'listItem', 'orderedList'], saved:'1. x' },
    { typed:'[] ',  ancestry:['paragraph', 'listItem', 'bulletList'],  saved:'- [ ] x' },
    { typed:'> ',   ancestry:['paragraph', 'blockquote'],             saved:'> x' },
  ];

  // risk: data accuracy — each typed prefix becomes the matching block and saves as that Markdown.
  it.each(blockShortcuts)('D8 typing "$typed" at the start of a new line converts it', ({ typed, ancestry, saved }) => {
    const editor = suite.editor('Intro\n');
    editor.caretAt('Intro');
    editor.press('Enter');

    editor.type(`${ typed }x`);

    expect(editor.ancestry().slice(0, ancestry.length)).toEqual(ancestry);
    expect(editor.saved).toBe(`Intro\n\n${ saved }\n`);
    expect(suite.reopened(editor.saved)).toEqual(['paragraph:Intro', `${ ancestry[ancestry.length - 1] }:x`]);
  });

  // risk: data accuracy — ``` + space converts the line into a code block.
  it('D8 typing ``` + space converts the line into a code block', () => {
    const editor = suite.editor('Intro\n\nx\n');
    editor.caretAt('x', true);
    editor.view.dispatch(editor.view.state.tr.delete(editor.findText('x'), editor.findText('x') + 1));

    editor.type('``` ');

    expect(editor.ancestry()).toEqual(['codeBlock']);
  });

  // risk: data accuracy — --- converts the line into a divider.
  it('D8 typing --- converts the line into a divider', () => {
    const editor = suite.editor('Intro\n\nx\n');
    editor.caretAt('x', true);
    editor.view.dispatch(editor.view.state.tr.delete(editor.findText('x'), editor.findText('x') + 1));

    editor.type('---');

    expect(editor.topLevel().map(node => node.type.name)).toContain('horizontalRule');
  });

  const inlineShortcuts:Array<{ typed:string; mark:string; saved:string }> = [
    { typed:'**bold**', mark:'strong', saved:'**bold**' },
    { typed:'_it_',     mark:'em',     saved:'_it_' },
    { typed:'`c`',      mark:'code',   saved:'`c`' },
  ];

  // risk: data accuracy — inline delimiters become marks as you type and save as the same delimiters.
  it.each(inlineShortcuts)('D8 typing $typed applies the $mark mark', ({ typed, mark, saved }) => {
    const editor = suite.editor('Hello\n');
    editor.caretAt('Hello');

    editor.type(` ${ typed }`);

    const marked = editor.view.state.doc.firstChild!.lastChild!;
    expect(marked.marks.map(item => item.type.name)).toEqual([mark]);
    expect(editor.saved).toBe(`Hello ${ saved }\n`);
  });

  // risk: data accuracy — Undo right after a shortcut reverts it to the literal typed characters.
  it('D8 Undo right after a heading shortcut restores the typed "## "', () => {
    const editor = suite.editor('Hello\n');
    editor.caretAt('Hello');
    editor.press('Enter');

    editor.type('## ');
    expect(editor.ancestry()).toEqual(['heading']);
    editor.undo();

    expect(editor.ancestry()).toEqual(['paragraph']);
    expect(editor.view.state.selection.$from.parent.textContent).toBe('## ');
  });
});

describe('D9 · Checklist boxes', () => {
  // risk: data accuracy — clicking the box toggles only the checked state; caret and text stay put.
  it('D9 clicking a checklist box toggles it without moving the caret', () => {
    const editor = suite.editor('- [ ] task one\n');
    const caret = editor.caretAt('task', true);
    const box = editor.host.querySelector<HTMLElement>('[aria-label="Mark task complete"]')!;

    const mousedown = new MouseEvent('mousedown', { bubbles:true, cancelable:true });
    box.dispatchEvent(mousedown);
    box.dispatchEvent(new MouseEvent('click', { bubbles:true, cancelable:true }));

    expect(mousedown.defaultPrevented).toBe(true);
    expect(editor.saved).toBe('- [x] task one\n');
    expect(editor.view.state.selection.empty).toBe(true);
    expect(editor.view.state.selection.from).toBe(caret);
  });
});

describe('D10 · Arrow keys out of structural blocks', () => {
  // risk: trapped caret — ArrowDown at the end of the last code line moves below the code block.
  it('D10 ArrowDown at the end of a code block moves below it', () => {
    const editor = suite.editor('```\ncode\n```\n');
    editor.caretAt('code');

    expect(editor.press('ArrowDown')).toBe(true);
    editor.type('after');

    expect(editor.saved).toBe('```\ncode\n```\nafter\n');
  });

  // risk: trapped caret — ArrowDown from the last table cell reaches the line below the table.
  it('D10 ArrowDown from the last table cell moves to the line below the table', () => {
    const editor = suite.editor('| A | B |\n| --- | --- |\n| 1 | 2 |\n');
    editor.caretAt('2');

    expect(editor.press('ArrowDown')).toBe(true);

    expect(editor.ancestry()).toEqual(['paragraph']);
  });
});

describe('D11 · Multi-block selection and select all', () => {
  // risk: data accuracy — typing over a selection across blocks replaces exactly the selected range.
  it('D11 typing over a selection spanning blocks replaces it', () => {
    const editor = suite.editor('First para\n\nSecond para\n\nThird\n');
    editor.select('para', 'Second');

    editor.type('X');

    expect(editor.saved).toBe('First X para\n\nThird\n');
  });

  // risk: data accuracy — Delete removes exactly the selected range across blocks.
  it('D11 Delete over a selection spanning blocks removes it', () => {
    const editor = suite.editor('First para\n\nSecond para\n\nThird\n');
    editor.select('para', 'Second');

    expect(editor.press('Delete')).toBe(true);

    expect(editor.saved).toBe('First  para\n\nThird\n');
  });

  // risk: data accuracy — Mod-A selects the whole document.
  it('D11 Mod-A selects the whole document and Backspace clears it', () => {
    const editor = suite.editor('First para\n\nSecond para\n');
    editor.caretAt('First');

    expect(editor.press('a', { mod:true })).toBe(true);
    expect(editor.view.state.selection.from).toBe(0);
    expect(editor.view.state.selection.to).toBe(editor.view.state.doc.content.size);
    editor.press('Backspace');

    expect(editor.saved).toBe('');
  });
});

describe('D12 · Paste', () => {
  // risk: injection / data accuracy — rich paste keeps structure and drops styles, classes and scripts.
  it('D12 pasting web HTML keeps headings, lists, bold and links and drops junk', () => {
    const editor = suite.editor('Hello\n');
    editor.caretAt('Hello');

    expect(editor.paste({
      'text/plain':'Big',
      'text/html':'<h2 style="color:red" class="gdoc">Big</h2><ul><li><b>bold</b> <a href="https://e.com" style="x">link</a></li></ul><script>alert(1)</script>',
    })).toBe(true);

    expect(editor.saved).toBe('Hello\n\n## Big\n- **bold** [link](https://e.com/)\n');
    expect(suite.reopened(editor.saved)).toEqual(['paragraph:Hello', 'heading:Big', 'bulletList:bold link']);
    expect(editor.host.innerHTML).not.toContain('style=');
    expect(editor.saved).not.toContain('alert');
  });

  // risk: data accuracy — Mod-Shift-V pastes the plain text only.
  it('D12 Mod-Shift-V pastes plain text even when HTML is offered', () => {
    const editor = suite.editor('Hello\n');
    editor.caretAt('Hello');

    editor.press('v', { mod:true, shift:true });
    editor.paste({ 'text/plain':'Big', 'text/html':'<h2>Big</h2>' });

    expect(editor.saved).toBe('HelloBig\n');
  });

  // risk: data accuracy — pasting a URL over selected text links the text instead of replacing it.
  it('D12 pasting a URL over selected text makes a link', () => {
    const editor = suite.editor('Hello world\n');
    editor.select('world', 'world');

    editor.paste({ 'text/plain':'https://example.com' });

    expect(editor.saved).toBe('Hello [world](https://example.com/)\n');
  });

  // risk: data accuracy — pasted Markdown text renders as blocks.
  it('D12 pasting Markdown text renders headings and lists', () => {
    const editor = suite.editor('Hello\n');
    editor.caretAt('Hello');

    editor.paste({ 'text/plain':'## Title\n\n- a\n- b' });

    expect(suite.reopened(editor.saved)).toEqual(['paragraph:Hello', 'heading:Title', 'bulletList:ab']);
  });
});

describe('D13 · Undo and redo', () => {
  // risk: data accuracy — one burst of typing is one undo step, and redo restores it.
  it('D13 a burst of typing undoes as one step and redoes', () => {
    const editor = suite.editor('Hello\n');
    editor.caretAt('Hello');

    editor.type(' big world');
    expect(editor.undoManager.undoStack).toHaveLength(1);
    editor.undo();
    expect(editor.saved).toBe('Hello\n');
    editor.redo();

    expect(editor.saved).toBe('Hello big world\n');
  });

  // risk: data accuracy — formatting, list changes and table edits are each undoable.
  it('D13 undo covers formatting, list changes and table edits', () => {
    const bold = suite.editor('Hello world\n');
    bold.select('world', 'world');
    bold.press('b', { mod:true });
    expect(bold.saved).toBe('Hello **world**\n');
    bold.undo();
    expect(bold.saved).toBe('Hello world\n');

    const list = suite.editor('- one\n- two\n');
    list.caretAt('two');
    list.press('Tab');
    expect(list.saved).toBe('- one\n  - two\n');
    list.undo();
    expect(list.saved).toBe('- one\n- two\n');

    const table = suite.editor('| A |\n| --- |\n| 1 |\n');
    table.caretAt('1');
    table.host.querySelector<HTMLButtonElement>('[aria-label="Insert row below"]')!.click();
    expect(table.saved).not.toBe('| A |\n| --- |\n| 1 |\n');
    table.undo();
    expect(table.saved).toBe('| A |\n| --- |\n| 1 |\n');
  });
});

describe('D14 · Caret after inserting a block', () => {
  // risk: data accuracy — after Insert table the caret is in the first cell, so typing fills it.
  it('D14 inserting a table puts the caret in its first cell', () => {
    const editor = suite.editor('Alpha\n\nBeta\n');
    editor.caretAt('Beta');

    editor.session.execute('table');
    editor.type('cell');

    expect(editor.ancestry()[0]).toBe('tableCell');
    expect(editor.view.state.selection.$from.parent.textContent).toBe('cell');
  });


  // risk: data accuracy — after a slash-menu quote the caret is inside the quote.
  it('D14 slash then Quote puts the caret inside the new quote', () => {
    const editor = suite.editor('Alpha\n\nBeta\n');
    editor.caretAt('Alpha');
    editor.press('Enter');

    editor.type('/');
    expect(editor.callbacks.openedMenus).toHaveLength(1);
    editor.session.execute('quote');
    editor.type('q');

    expect(editor.ancestry()).toEqual(['paragraph', 'blockquote']);
    expect(suite.reopened(editor.saved)).toEqual(['paragraph:Alpha', 'blockquote:q', 'paragraph:Beta']);
  });

});

describe('D15 · Toolbar state follows the caret', () => {
  // risk: data accuracy — the style label and list state reflect the block under the caret.
  it('D15 the toolbar reports heading level and list kind for the caret block', () => {
    const editor = suite.editor('## Title\n\n- item\n\n**strong** text\n');

    editor.caretAt('Title');
    expect(editor.callbacks.uiStates.at(-1)?.styleLabel).toBe('Heading 2');
    editor.caretAt('item');
    expect(editor.callbacks.uiStates.at(-1)?.active.bulletList).toBe(true);
    editor.caretAt('stro');
    expect(editor.callbacks.uiStates.at(-1)?.active.bold).toBe(true);
  });

  // risk: data accuracy — after Mod-B on a selected word the Bold button shows active.
  it('D15 the Bold button is active right after bolding a word mid-sentence', () => {
    const editor = suite.editor('Hello world\n');
    editor.select('world', 'world');

    editor.press('b', { mod:true });

    expect(editor.callbacks.uiStates.at(-1)?.active.bold).toBe(true);
  });
});

describe('D16 · Autosave does not disturb editing', () => {
  // risk: data loss — the save echo of the same text must not move the caret, selection or drop typing.
  it('D16 the save echo keeps caret and selection and the next keystroke lands in place', () => {
    const editor = suite.editor('Hello world\n');
    editor.caretAt('Hello');
    editor.type(' big');
    editor.select('big', 'big');
    const { from, to } = editor.view.state.selection;

    editor.session.syncExternalSource(editor.saved);

    expect([editor.view.state.selection.from, editor.view.state.selection.to]).toEqual([from, to]);
    editor.caretAt('big');
    editor.type('!');
    expect(editor.saved).toBe('Hello big! world\n');
  });
});

describe('D17 · Long documents', () => {
  // risk: performance — typing in a 1,500-block document stays fast and saves only the edited block.
  it('D17 typing in a long document is fast and touches only the edited paragraph', () => {
    const source = Array.from({ length:1500 }, (_, index) => `Paragraph number ${ index } with some text.`).join('\n\n') + '\n';
    const editor = suite.editor(source);
    editor.caretAt('Paragraph number 750 ');

    const started = performance.now();
    editor.type('quick ');
    const perKeystroke = (performance.now() - started) / 'quick '.length;

    expect(editor.saved).toBe(source.replace('Paragraph number 750 ', 'Paragraph number 750 quick '));
    expect(perKeystroke).toBeLessThan(250);
  });

  // risk: lost place — a change above the caret (from another writer) keeps the caret on the same text.
  it('D17 a block inserted above keeps the caret on the same word', () => {
    const editor = suite.editor('Top\n\nTarget word here\n');
    editor.caretAt('Target ');

    editor.session.syncExternalSource('Inserted above\n\nTop\n\nTarget word here\n');
    editor.type('X');

    expect(editor.saved).toBe('Inserted above\n\nTop\n\nTarget Xword here\n');
  });
});

/**
 * Mounts the real RichMarkdownEditingArea the way DocumentEditorShell does when it shows the
 * leading H1 as the paper title (.has-markdown-heading) and captures its EditorView.
 */
class TitledEditingAreaFixture {
  readonly shell = document.createElement('main');
  private readonly layout = new JsdomLayoutShim();
  private wrapper?:VueWrapper;
  private captured?:EditorView;

  constructor(titled:boolean) {
    if (titled) this.shell.classList.add('paper-sheet', 'has-markdown-heading');
  }

  mount(source:string):this {
    this.layout.install();
    document.body.append(this.shell);
    const original = EditorView.prototype.setProps;
    const fixture = this;
    const spy = vi.spyOn(EditorView.prototype, 'setProps').mockImplementation(function(this:EditorView, props) {
      fixture.captured = this;
      return original.call(this, props);
    });
    this.wrapper = mount(RichMarkdownEditingArea, { attachTo:this.shell, props:{ modelValue:source, readOnly:false } });
    spy.mockRestore();
    if (!this.captured) throw new Error('RichMarkdownEditingArea did not create an editor view');
    return this;
  }

  get view():EditorView { return this.captured!; }

  caretAtStartOf(text:string):void {
    let found = -1;
    this.view.state.doc.descendants((node, position) => {
      if (found < 0 && node.isText && node.text?.includes(text)) found = position + node.text.indexOf(text);
      return found < 0;
    });
    if (found < 0) throw new Error(`Text not found in editor: ${ JSON.stringify(text) }`);
    this.view.dispatch(this.view.state.tr.setSelection(TextSelection.create(this.view.state.doc, found)));
  }

  press(key:string):boolean {
    const event = new KeyboardEvent('keydown', { key, code:key, bubbles:true, cancelable:true });
    this.view.dom.dispatchEvent(event);
    return event.defaultPrevented;
  }

  blocks():string[] {
    const blocks:string[] = [];
    this.view.state.doc.forEach(node => {
      if (node.attrs.trailingPlaceholder !== true) blocks.push(`${ node.type.name }:${ node.textContent }`);
    });
    return blocks;
  }

  destroy():void {
    this.wrapper?.unmount();
    this.shell.remove();
    this.layout.restore();
  }
}

describe('Hidden document title · the shell shows the leading H1 as the title, so keys never enter it', () => {
  const fixtures:TitledEditingAreaFixture[] = [];
  const area = (titled:boolean, source:string) => {
    const fixture = new TitledEditingAreaFixture(titled).mount(source);
    fixtures.push(fixture);
    return fixture;
  };
  afterEach(() => fixtures.splice(0).forEach(fixture => fixture.destroy()));

  // risk: data integrity — Backspace at the start of the first body paragraph must not merge body text into the hidden title.
  it('Backspace at the start of the first paragraph does not merge it into the hidden H1', () => {
    const editor = area(true, '# Plan\n\nFirst line\n\nSecond line\n');
    editor.caretAtStartOf('First line');

    editor.press('Backspace');

    expect(editor.blocks()).toEqual(['heading:Plan', 'paragraph:First line', 'paragraph:Second line']);
    expect(editor.view.state.selection.$from.parent.textContent).toBe('First line');
  });

  // risk: data integrity — ArrowLeft at the start of the first paragraph must not park the caret inside the invisible title.
  it('ArrowLeft at the start of the first paragraph keeps the caret out of the hidden H1', () => {
    const editor = area(true, '# Plan\n\nFirst line\n');
    editor.caretAtStartOf('First line');

    expect(editor.press('ArrowLeft')).toBe(true);
    expect(editor.view.state.selection.$from.parent.type.name).toBe('paragraph');
  });

  // risk: data integrity — the guard must only apply to the first paragraph; Backspace still joins later paragraphs.
  it('Backspace still joins the second paragraph into the first', () => {
    const editor = area(true, '# Plan\n\nFirst line\n\nSecond line\n');
    editor.caretAtStartOf('Second line');

    editor.press('Backspace');

    expect(editor.blocks()).toEqual(['heading:Plan', 'paragraph:First lineSecond line']);
  });

  // risk: data integrity — without the paper title (no .has-markdown-heading) the H1 is visible and Backspace joins normally.
  it('outside a titled paper Backspace joins the paragraph into the visible H1 as usual', () => {
    const editor = area(false, '# Plan\n\nFirst line\n');
    editor.caretAtStartOf('First line');

    editor.press('Backspace');

    expect(editor.blocks()).toEqual(['heading:PlanFirst line']);
  });
});

describe('Front matter · hidden in the editor but kept byte-exact', () => {
  // risk: data integrity — hidden front matter must still be saved exactly as written when the body is edited.
  it('renders front matter as a hidden, non-editable block and saves it unchanged after a body edit', () => {
    const source = '---\ntitle: Plan\ntags: [a, b]\n---\n\nBody text\n';
    const editor = suite.editor(source);

    const hidden = editor.host.querySelector('.rich-front-matter-hidden') as HTMLElement | null;
    expect(hidden?.getAttribute('aria-hidden')).toBe('true');
    expect(hidden?.contentEditable).toBe('false');
    editor.caretAt('Body text');
    editor.type('!');

    expect(editor.saved).toBe('---\ntitle: Plan\ntags: [a, b]\n---\n\nBody text!\n');
  });
});

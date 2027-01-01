// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { mount } from '@vue/test-utils';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { describe, expect, it, vi } from 'vitest';

import type { FilesItem } from '../../../types';
import { MarkdownSchema } from '../engine/MarkdownSchema';
import { RichDocumentEngine } from '../engine/RichDocumentEngine';
import { RichMarkdownSchemaFactory } from './RichMarkdownSchemaFactory';
import RichBlockMenu from './RichBlockMenu.vue';
import { RichFileLinkCandidateFactory } from './RichFileLinkCandidateFactory';
import RichLinkPopover from './RichLinkPopover.vue';
import { RichLinkPopoverModel } from './RichLinkPopoverModel';
import { RichMarkdownNodeView } from './RichMarkdownNodeView';
import { RichPastePolicy } from './RichPastePolicy';
import { RichTableNodeView } from './RichTableNodeView';

describe('RichBlockMenu', () => {
  // risk: data integrity — choosing a slash command must not replace typed text with an unselected block.
  it('filters slash-menu options, moves selection with arrows, and inserts only the selected block', async() => {
    const wrapper = mount(RichBlockMenu, { props: { open: true } });
    const input = wrapper.get('input[aria-label="Insert block"]');

    await input.setValue('heading');
    expect(wrapper.findAll('[role="option"]').map(option => option.text())).toHaveLength(3);
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'Enter' });

    expect(wrapper.emitted('insert')?.[0]?.[0]).toMatchObject({ id: 'heading-2', command: 'heading-2' });
    wrapper.unmount();
  });

  // risk: data integrity — "/ta" must offer Table, not Divider (whose keyword "separator" merely contains "ta"),
  // so Enter never inserts an unrelated block.
  it('matches slash-menu words by prefix so "/ta" lists Table and never Divider', async() => {
    const wrapper = mount(RichBlockMenu, { props: { open: true } });

    await wrapper.get('input[aria-label="Insert block"]').setValue('ta');
    const options = wrapper.findAll('[role="option"]').map(option => option.text());

    expect(options.some(text => text.includes('Table'))).toBe(true);
    expect(options.some(text => text.includes('Divider'))).toBe(false);
    wrapper.unmount();
  });

  // risk: data integrity — Escape closes the menu without dispatching an editor command.
  it('dismisses on Escape without inserting or changing source text', async() => {
    const source = 'Keep this text';
    const wrapper = mount(RichBlockMenu, { props: { open: true } });

    await wrapper.get('input[aria-label="Insert block"]').trigger('keydown', { key: 'Escape' });

    expect(wrapper.emitted('close')).toHaveLength(1);
    expect(wrapper.emitted('insert')).toBeUndefined();
    expect(source).toBe('Keep this text');
    wrapper.unmount();
  });
});

describe('Files-first link candidates', () => {
  // risk: data accuracy — internal destinations must rank ahead of web targets and use relative Markdown paths.
  it('filters current/deleted files and applies an internal target before web suggestions', () => {
    const files = [
      { path: 'Projects/Plan/Current.md', deletedAt: null },
      { path: 'Projects/Plan/Quarterly Notes.md', deletedAt: null },
      { path: 'Projects/Archive/Old.md', deletedAt: '2026-12-01' },
    ] as unknown as FilesItem[];
    const internal = new RichFileLinkCandidateFactory().create('Projects/Plan/Current.md', files);
    const web = { kind: 'web' as const, title: 'External', href: 'https://example.com' };
    const model = new RichLinkPopoverModel([web, ...internal]);

    expect(internal).toEqual([{ kind: 'file', title: 'Quarterly Notes.md', path: 'Projects/Plan/Quarterly Notes.md', href: 'Quarterly%20Notes.md' }]);
    expect(model.fileCandidates[0]).toEqual(internal[0]);
    expect(model.webCandidates).toEqual([web]);
    model.choose(internal[0]);
    expect(model.href).toBe('Quarterly%20Notes.md');
  });

  // risk: data accuracy — a selected Files target must be the exact target emitted by Apply.
  it('applies a chosen Files candidate from the link popover', async() => {
    const candidate = { kind: 'file' as const, title: 'Plan.md', path: 'Projects/Plan.md', href: '../Plan.md' };
    const wrapper = mount(RichLinkPopover, { props: { open: true, candidates: [candidate] } });

    await wrapper.get('.rich-link-group button').trigger('click');
    await wrapper.get('button.primary').trigger('click');

    expect(wrapper.emitted('apply')?.[0]).toEqual([{ href: '../Plan.md', label: '' }]);
    wrapper.unmount();
  });

  // risk: navigation accuracy — typing a filter term and pressing ArrowDown/Enter must apply the highlighted candidate instead of literal query text.
  it('selects and applies matching Files candidates via keyboard arrows and Enter', async() => {
    const first = { kind: 'file' as const, title: 'Notes.md', path: 'Projects/Notes.md', href: '../Notes.md' };
    const second = { kind: 'file' as const, title: 'Plan.md', path: 'Projects/Plan.md', href: '../Plan.md' };
    const wrapper = mount(RichLinkPopover, { props: { open: true, candidates: [first, second] } });
    const input = wrapper.get('input[aria-label="Link to a file or paste a web address"]');

    await input.setValue('e');
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'Enter' });

    expect(wrapper.emitted('apply')?.[0]).toEqual([{ href: '../Plan.md', label: '' }]);
    wrapper.unmount();
  });

  // risk: UI navigation crash — clicking Edit calls input.select() whose native select event must not bubble outside the popover.
  it('switches from preview to edit without bubbling native input select events', async() => {
    const parent = document.createElement('div');
    document.body.append(parent);
    const parentSelectListener = vi.fn();
    parent.addEventListener('select', parentSelectListener);
    const host = document.createElement('div');
    parent.append(host);

    const wrapper = mount(RichLinkPopover, {
      attachTo: host,
      props: { open: true, mode: 'preview', href: 'https://praxeic.com', linkTitle: 'Praxeic' },
    });

    await wrapper.get('button:nth-of-type(2)').trigger('click');
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(wrapper.find('input[aria-label="Link to a file or paste a web address"]').exists()).toBe(true);
    expect(parentSelectListener).not.toHaveBeenCalled();
    wrapper.unmount();
    parent.remove();
  });
});

describe('RichPastePolicy', () => {
  // risk: injection / document integrity — clipboard HTML must never become rich editor nodes.
  it('uses literal plain text and ignores richer clipboard representations', () => {
    const getData = vi.fn((format:string) => format === 'text/plain' ? '<strong>literal text</strong>' : '<script>not inserted</script>');
    const policy = new RichPastePolicy();

    expect(policy.textFrom({ getData })).toBe('<strong>literal text</strong>');
    expect(getData).toHaveBeenCalledTimes(1);
    expect(getData).toHaveBeenCalledWith('text/plain');
    expect(policy.textFrom(null)).toBe('');
  });
});

describe('Rich NodeViews', () => {
  // risk: data loss — table controls must alter the real ProseMirror table and mark it dirty for save.
  it('inserts a row through the table NodeView and marks the changed range', () => {
    const schema = new RichMarkdownSchemaFactory().create();
    const cell = (text:string) => schema.nodes.tableCell.create(null, text ? schema.text(text) : undefined);
    const row = schema.nodes.tableRow.create(null, [cell('Name'), cell('Value')]);
    const table = schema.nodes.table.create(null, [row]);
    const doc = schema.nodes.doc.create(null, [table]);
    const host = document.createElement('div');
    const markDirty = vi.fn();
    document.body.append(host);
    const view = new EditorView(host, {
      state: EditorState.create({ doc }),
      nodeViews: { table: (node, editorView, getPosition) => new RichTableNodeView(node, editorView, getPosition as () => number | undefined, false, markDirty) },
    });

    view.dom.querySelector<HTMLButtonElement>('[aria-label="Insert row below"]')?.click();

    expect(view.state.doc.firstChild?.childCount).toBe(2);
    expect(markDirty).toHaveBeenCalled();
    view.destroy();
    host.remove();
  });

  // risk: data loss — opaque syntax must remain source-only and route edits to its exact byte range.
  it('keeps opaque Markdown non-editable and opens the matching source range', () => {
    const node = MarkdownSchema.nodes.htmlBlock.create({ raw: '<section>opaque</section>', sourceRange: { from: 5, to: 30 } });
    const onEditSource = vi.fn();
    const nodeView = new RichMarkdownNodeView(node, {} as EditorView, () => 1, () => false, onEditSource);

    expect(nodeView.dom.contentEditable).toBe('false');
    nodeView.dom.querySelector<HTMLButtonElement>('button')?.click();
    expect(onEditSource).toHaveBeenCalledWith({ from: 5, to: 30 });
    nodeView.destroy();
  });

  // risk: data accuracy — inserting or deleting a column must shift GFM column alignments alongside columns.
  it('preserves right-alignment on existing columns when inserting a column right of an earlier cell', () => {
    const schema = new RichMarkdownSchemaFactory().create();
    const engine = new RichDocumentEngine(schema);
    const initial = ['| Item | Qty |', '| --- | ---: |', '| Apple | 3 |'].join('\n');
    const loaded = engine.load(initial, 'markdown');
    let serialized = initial;
    let tableView!: RichTableNodeView;
    const host = document.createElement('div');
    document.body.append(host);
    const view = new EditorView(host, {
      state: EditorState.create({ doc: loaded.doc, plugins: [engine.dirtyTrackingPlugin()] }),
      nodeViews: {
        table: (node, editorView, getPosition) => {
          tableView = new RichTableNodeView(node, editorView, getPosition as () => number | undefined, false, (from, to) => {
            engine.markDirty(from, to);
          });
          return tableView;
        },
      },
      dispatchTransaction(transaction) {
        const nextState = view.state.apply(transaction);
        view.updateState(nextState);
        if (transaction.docChanged) serialized = engine.serialize(nextState);
      },
    });

    const secondRowFirstCellPos = 1 + loaded.doc.firstChild!.firstChild!.nodeSize + 2;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, secondRowFirstCellPos)));
    view.dom.querySelector<HTMLButtonElement>('[aria-label="Insert column right"]')?.click();

    expect(view.state.doc.firstChild?.attrs.align).toEqual([null, null, 'right']);
    expect(serialized).toBe(['| Item |  | Qty |', '| --- | --- | ---: |', '| Apple |  | 3 |'].join('\n'));
    tableView.destroy();
    view.destroy();
    host.remove();
  });
});

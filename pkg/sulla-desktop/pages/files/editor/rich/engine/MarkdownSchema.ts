// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Schema } from 'prosemirror-model';

export interface MarkdownSourceRange {
  from: number;
  to: number;
}

const sourceRange = { default: null };

/**
 * ProseMirror schema shared by the rich markdown engine and the editing UI.
 * Raw/opaque nodes intentionally carry their exact source slice so changing
 * unrelated content never asks the schema to reconstruct syntax it cannot model.
 */
export const MarkdownSchema = new Schema({
  nodes: {
    doc: { content: 'block*' },
    paragraph: {
      content: 'inline*',
      group: 'block',
      attrs: { sourceRange, prefix: { default: '' }, trailing: { default: '' }, trailingPlaceholder: { default: false } },
    },
    heading: {
      content: 'inline*',
      group: 'block',
      attrs: {
        level: { default: 1 }, sourceRange, style: { default: 'atx' },
        marker: { default: '#' }, setextMarker: { default: null }, prefix: { default: '' },
      },
    },
    blockquote: {
      content: 'block+', group: 'block',
      attrs: { sourceRange, marker: { default: '>' }, prefix: { default: '> ' } },
    },
    bulletList: {
      content: 'listItem+', group: 'block',
      attrs: { sourceRange, marker: { default: '-' }, tight: { default: true } },
    },
    orderedList: {
      content: 'listItem+', group: 'block',
      attrs: {
        sourceRange, order: { default: 1 }, delimiter: { default: '.' },
        marker: { default: '1.' }, tight: { default: true },
      },
    },
    listItem: {
      content: 'block+',
      attrs: {
        sourceRange, marker: { default: '-' }, checked: { default: null },
        checkboxRange: { default: null },
      },
    },
    codeBlock: {
      content: 'text*', group: 'block', marks: '', code: true,
      attrs: {
        sourceRange, fenced: { default: true }, fenceChar: { default: '`' },
        fenceLength: { default: 3 }, fenceInfo: { default: '' }, indent: { default: '' },
      },
    },
    horizontalRule: {
      group: 'block', atom: true,
      attrs: { sourceRange, marker: { default: '---' } },
    },
    table: {
      content: 'tableRow+', group: 'block',
      attrs: { sourceRange, align: { default: [] } },
    },
    tableRow: { content: 'tableCell+' },
    tableCell: {
      content: 'inline*',
      attrs: {
        sourceRange, align: { default: null }, paddingLeft: { default: '' },
        paddingRight: { default: '' }, leadingPipe: { default: false }, trailingPipe: { default: false },
      },
    },
    hardBreak: { inline: true, group: 'inline', atom: true, selectable: false, attrs: { sourceRange, style: { default: 'spaces' } } },
    image: {
      inline: true, group: 'inline', atom: true,
      attrs: { sourceRange, src: { default: '' }, alt: { default: '' }, title: { default: null } },
    },
    htmlBlock: { group: 'block', atom: true, attrs: { raw: { default: '' }, sourceRange } },
    htmlInline: { inline: true, group: 'inline', atom: true, attrs: { raw: { default: '' }, sourceRange } },
    footnoteRef: { inline: true, group: 'inline', atom: true, attrs: { raw: { default: '' }, identifier: { default: '' }, sourceRange } },
    footnoteDef: { group: 'block', atom: true, attrs: { raw: { default: '' }, identifier: { default: '' }, sourceRange } },
    frontMatter: { group: 'block', atom: true, attrs: { raw: { default: '' }, delimiter: { default: '---' }, sourceRange } },
    mathInline: { inline: true, group: 'inline', atom: true, attrs: { raw: { default: '' }, sourceRange } },
    mathBlock: { group: 'block', atom: true, attrs: { raw: { default: '' }, delimiter: { default: '$$' }, sourceRange } },
    refLink: { inline: true, group: 'inline', atom: true, attrs: { raw: { default: '' }, sourceRange } },
    rawUnknown: { inline: true, group: 'inline', atom: true, attrs: { raw: { default: '' }, sourceRange } },
    text: { group: 'inline' },
  },
  marks: {
    em: { attrs: { delimiter: { default: '*' }, sourceRange } },
    strong: { attrs: { delimiter: { default: '**' }, sourceRange } },
    strike: { attrs: { delimiter: { default: '~~' }, sourceRange } },
    code: { attrs: { delimiter: { default: '`' }, sourceRange } },
    link: {
      attrs: { href: { default: '' }, title: { default: null }, sourceRange, style: { default: 'inline' } },
      inclusive: false,
    },
  },
});

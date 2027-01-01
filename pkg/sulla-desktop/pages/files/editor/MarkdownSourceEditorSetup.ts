// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { type Extension } from '@codemirror/state';
import { EditorView, lineNumbers } from '@codemirror/view';

/** CodeMirror extensions and syntax palette for Markdown's editable source view. */
export class MarkdownSourceEditorSetup {
  private readonly sourceHighlighting = HighlightStyle.define([
    { tag:[tags.heading1, tags.heading2, tags.heading3, tags.heading4, tags.heading5, tags.heading6], color:'var(--accent-primary-hover)', fontWeight:'600' },
    { tag:[tags.processingInstruction, tags.punctuation], color:'var(--text-muted)' },
    { tag:tags.strong, fontWeight:'700' },
    { tag:tags.emphasis, fontStyle:'italic' },
    { tag:tags.link, color:'var(--text-link)' },
    { tag:tags.url, color:'var(--text-link)' },
    { tag:tags.monospace, color:'var(--text-accent)' },
    { tag:tags.quote, color:'var(--text-secondary)' },
  ]);
  private readonly sourceTypography = EditorView.theme({
    '.cm-content, .cm-gutter': {
      fontFamily:'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
      fontSize:'13px',
      lineHeight:'1.7',
    },
    '.cm-gutters': { background:'transparent', border:'0' },
    '.cm-lineNumbers .cm-gutterElement': { minWidth:'40px', padding:'0 8px 0 0' },
    '.cm-line': { padding:'0 16px' },
  });

  extensions():Extension[] {
    return [lineNumbers(), EditorView.lineWrapping, markdown({ base:markdownLanguage }), syntaxHighlighting(this.sourceHighlighting), this.sourceTypography];
  }
}

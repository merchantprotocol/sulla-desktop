// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { python } from '@codemirror/lang-python';
import { sql } from '@codemirror/lang-sql';
import { xml } from '@codemirror/lang-xml';
import { yaml } from '@codemirror/lang-yaml';
import { StreamLanguage, syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { c, clike, cpp, java, kotlin } from '@codemirror/legacy-modes/mode/clike';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { go } from '@codemirror/legacy-modes/mode/go';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { rust } from '@codemirror/legacy-modes/mode/rust';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { swift } from '@codemirror/legacy-modes/mode/swift';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import type { Extension } from '@codemirror/state';
import { tags } from '@lezer/highlight';

/** Selects a CodeMirror 6 language and a theme-token-based highlighter for a Files path. */
export class CodeLanguageExtensionFactory {
  private readonly highlighting = syntaxHighlighting(HighlightStyle.define([
    { tag: [tags.keyword, tags.controlKeyword], color: 'var(--text-accent)' },
    { tag: [tags.string, tags.special(tags.string)], color: 'var(--text-success)' },
    { tag: tags.number, color: 'var(--text-warning)' },
    { tag: [tags.bool, tags.atom], color: 'var(--text-accent)' },
    { tag: tags.comment, color: 'var(--text-muted)', fontStyle: 'italic' },
    { tag: [tags.name, tags.variableName], color: 'var(--text-primary)' },
    { tag: [tags.typeName, tags.className], color: 'var(--text-info)' },
    { tag: [tags.propertyName, tags.labelName], color: 'var(--accent-primary-hover)' },
    { tag: tags.function(tags.variableName), color: 'var(--accent-primary)' },
    { tag: [tags.operator, tags.punctuation], color: 'var(--text-secondary)' },
    { tag: tags.invalid, color: 'var(--status-error)', textDecoration: 'underline wavy' },
  ]));

  create(path:string):Extension[] {
    const fileName = path.split(/[\\/]/).at(-1)?.toLowerCase() ?? path.toLowerCase();
    const extension = fileName.endsWith('.env.example') ? '.env.example' : fileName.slice(fileName.lastIndexOf('.'));
    const language = this.languageFor(extension, fileName);
    return language ? [language, this.highlighting] : [];
  }

  private languageFor(extension:string, fileName:string):Extension | undefined {
    if (extension === '.json' || extension === '.jsonc') return json();
    if (extension === '.yaml' || extension === '.yml') return yaml();
    if (extension === '.js' || extension === '.mjs' || extension === '.cjs' || extension === '.ts' || extension === '.tsx' || extension === '.jsx') {
      return javascript({ typescript: extension === '.ts' || extension === '.tsx', jsx: extension === '.tsx' || extension === '.jsx' });
    }
    if (extension === '.vue') return html();
    if (extension === '.py') return python();
    if (extension === '.css') return css();
    if (extension === '.scss') return css();
    if (extension === '.sql') return sql();
    if (extension === '.xml') return xml();
    if (extension === '.go') return StreamLanguage.define(go);
    if (extension === '.rs') return StreamLanguage.define(rust);
    if (extension === '.java') return StreamLanguage.define(java);
    if (extension === '.rb') return StreamLanguage.define(ruby);
    if (extension === '.c' || extension === '.h') return StreamLanguage.define(c);
    if (extension === '.cpp') return StreamLanguage.define(cpp);
    if (extension === '.swift') return StreamLanguage.define(swift);
    if (extension === '.kt') return StreamLanguage.define(kotlin);
    if (extension === '.php') return StreamLanguage.define(clike({ name: 'php', keywords: this.phpKeywords() }));
    if (extension === '.sh' || extension === '.bash' || extension === '.zsh' || extension === '.env.example' || fileName === 'makefile') return StreamLanguage.define(shell);
    if (extension === '.toml' || extension === '.ini' || extension === '.conf') return StreamLanguage.define(toml);
    if (fileName === 'dockerfile') return StreamLanguage.define(dockerFile);
    return undefined;
  }

  private phpKeywords():Record<string, boolean> {
    return Object.fromEntries('abstract and array as break callable case catch class clone const continue declare default do else elseif empty endfor endforeach endif endswitch endwhile eval exit extends final finally for foreach function global goto if implements include include_once instanceof insteadof interface isset list namespace new or print private protected public require require_once return static switch throw trait try unset use var while xor yield'.split(' ').map(keyword => [keyword, true]));
  }
}

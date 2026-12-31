// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type DocumentLineSeparator = '\n' | '\r\n' | '\r';
export type DocumentLineEndingInfo = { separator:DocumentLineSeparator; mixed:boolean; hasLineBreak:boolean };

/** Detects and converts source line endings without letting CodeMirror's internal LF offsets leak into Y.Text. */
export class DocumentLineEndings {
  inspect(source:string):DocumentLineEndingInfo {
    const separators = source.match(/\r\n|\r|\n/g) ?? [];
    if (!separators.length) return { separator:'\n', mixed:false, hasLineBreak:false };
    const separator = separators[0] as DocumentLineSeparator;
    return { separator, mixed:separators.some(value => value !== separator), hasLineBreak:true };
  }

  toEditor(source:string, info = this.inspect(source)):string {
    return info.mixed ? source : source.replace(/\r\n|\r|\n/g, '\n');
  }

  toSource(editorText:string, info:DocumentLineEndingInfo):string {
    return info.mixed ? editorText : editorText.replace(/\r\n|\r|\n/g, info.separator);
  }
}

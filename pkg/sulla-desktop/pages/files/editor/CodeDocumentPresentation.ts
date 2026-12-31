// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DocumentLineEndings } from './DocumentLineEndings';

export interface CodeDocumentPresentationInfo {
  language:string;
  indentation:string;
  lineEnding:string;
  isJson:boolean;
}

/** Describes code-file formatting and provides the explicit, opt-in JSON formatter. */
export class CodeDocumentPresentation {
  constructor(private readonly lineEndings = new DocumentLineEndings()) {}

  describe(content:string, path:string):CodeDocumentPresentationInfo {
    const extension = path.toLowerCase().split('.').at(-1) ?? '';
    const info = this.lineEndings.inspect(content);
    const lineEnding = info.mixed ? 'Mixed' : !info.hasLineBreak ? 'No line breaks' : info.separator === '\r\n' ? 'CRLF' : info.separator === '\r' ? 'CR' : 'LF';
    return {
      language:extension === 'json' ? 'JSON' : extension ? extension.toUpperCase() : 'Code',
      indentation:this.detectIndentation(content),
      lineEnding,
      isJson:extension === 'json',
    };
  }

  formatJson(content:string, lineEndingSource = content):string|null {
    const info = this.lineEndings.inspect(lineEndingSource);
    if (info.mixed) return null;
    try {
      const formatted = JSON.stringify(JSON.parse(content), null, 2);
      if (formatted === undefined) return null;
      const separator = info.separator;
      const sourceEnding = lineEndingSource.match(/(?:\r\n|\r|\n)$/)?.[0];
      return formatted.replace(/\n/g, separator) + (sourceEnding ? separator : '');
    } catch {
      return null;
    }
  }

  private detectIndentation(content:string):string {
    const levels = content.split(/\r\n|\r|\n/)
      .filter(line => line.trim())
      .map(line => /^(\s*)/.exec(line)?.[1] ?? '')
      .filter(prefix => prefix.length > 0);
    if (!levels.length) return 'No indentation';
    if (levels.some(prefix => prefix.includes('\t'))) return 'Tabs';
    const smallestLevel = Math.min(...levels.map(prefix => prefix.length));
    return `${smallestLevel} ${smallestLevel === 1 ? 'space' : 'spaces'}`;
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Diagnostic } from '@codemirror/lint';
import { parseDocument } from 'yaml';

export interface CodeDocumentIssue {
  kind:'JSON' | 'YAML';
  message:string;
  from:number;
  to:number;
  line:number;
  column:number;
}

/** Debounced editor caller uses this parser to flag JSON/YAML without blocking saves. */
export class CodeDocumentValidator {
  validate(content:string, path:string):CodeDocumentIssue | null {
    const normalizedPath = path.toLowerCase();
    if (normalizedPath.endsWith('.json')) {
      try {
        JSON.parse(content);
        return null;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : 'Invalid JSON syntax';
        return this.issue(content, 'JSON', message, this.jsonErrorOffset(content, message));
      }
    }
    if (normalizedPath.endsWith('.yaml') || normalizedPath.endsWith('.yml')) {
      try {
        const error = parseDocument(content).errors[0];
        if (!error) return null;
        const offset = error.pos?.[0] ?? this.offsetForLineColumn(content, error.linePos?.[0]?.line, error.linePos?.[0]?.col) ?? content.length;
        return this.issue(content, 'YAML', error.message, offset);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : 'Invalid YAML syntax';
        return this.issue(content, 'YAML', message, content.length);
      }
    }
    return null;
  }

  diagnostic(issue:CodeDocumentIssue):Diagnostic {
    return { from: issue.from, to: issue.to, severity: 'error', message: issue.message };
  }

  private jsonErrorOffset(content:string, message:string):number {
    const position = /\bposition\s+(\d+)/i.exec(message) ?? /\boffset\s+(\d+)/i.exec(message);
    if (position) return Math.min(content.length, Number(position[1]));
    const lineColumn = /\bline\s+(\d+)\s+column\s+(\d+)/i.exec(message);
    if (lineColumn) return this.offsetForLineColumn(content, Number(lineColumn[1]), Number(lineColumn[2])) ?? content.length;
    return content.length;
  }

  private offsetForLineColumn(content:string, line:number | undefined, column:number | undefined):number | undefined {
    if (line === undefined || column === undefined) return undefined;
    let currentLine = 1;
    let offset = 0;
    while (offset < content.length && currentLine < line) {
      if (content[offset] === '\n') currentLine++;
      offset++;
    }
    return Math.min(content.length, offset + Math.max(0, column - 1));
  }

  private issue(content:string, kind:CodeDocumentIssue['kind'], message:string, position:number):CodeDocumentIssue {
    const from = Math.max(0, Math.min(content.length, position));
    let line = 1;
    let column = 1;
    for (let index = 0; index < from; index++) {
      if (content[index] === '\n') {
        line++;
        column = 1;
      } else {
        column++;
      }
    }
    return { kind, message, from, to: Math.min(content.length, from + 1), line, column };
  }
}

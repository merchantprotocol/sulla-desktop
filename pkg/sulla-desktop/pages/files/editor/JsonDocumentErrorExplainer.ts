// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface JsonDocumentExplanation {
  message:string;
  offset:number;
  missingCommaAt?:number;
}

interface SourceLine {
  from:number;
  to:number;
  text:string;
}

/** Converts engine-specific JSON parser errors into concise, source-located guidance. */
export class JsonDocumentErrorExplainer {
  explain(content:string, parserMessage:string):JsonDocumentExplanation {
    const parserOffset = this.parserOffset(content, parserMessage);
    const comma = this.findMissingComma(content, parserOffset);
    if (comma) {
      return {
        message:`Line ${comma.line.number}: a comma is missing after ${comma.line.text.trim()}. You can still save it.`,
        offset:Math.max(comma.line.from, comma.insertAt - 1),
        missingCommaAt:comma.insertAt,
      };
    }

    const line = this.lineAt(content, parserOffset);
    return {
      message:`Line ${line.number}: this JSON has a syntax error. You can still save it.`,
      offset:parserOffset,
    };
  }

  private parserOffset(content:string, message:string):number {
    const position = /\bposition\s+(\d+)/i.exec(message) ?? /\boffset\s+(\d+)/i.exec(message);
    if (position) return Math.min(content.length, Number(position[1]));
    const lineColumn = /\bline\s+(\d+)\s+column\s+(\d+)/i.exec(message);
    if (lineColumn) return this.offsetForLineColumn(content, Number(lineColumn[1]), Number(lineColumn[2]));
    return content.length;
  }

  private findMissingComma(content:string, parserOffset:number):{line:SourceLine & {number:number};insertAt:number}|undefined {
    const nextLine = this.lineAt(content, parserOffset);
    const nextText = nextLine.text.trim();
    if (!this.isJsonMember(nextText)) return undefined;

    let previous = this.previousNonEmptyLine(content, nextLine.from);
    if (!previous || /,\s*$/.test(previous.text) || !this.isJsonMember(previous.text.trim())) return undefined;
    const insertAt = previous.from + previous.text.trimEnd().length;
    const numberedPrevious = { ...previous, number:this.lineNumberAt(content, previous.from) };
    return { line:numberedPrevious, insertAt };
  }

  private isJsonMember(text:string):boolean {
    if (!/^"(?:\\.|[^"\\])*"\s*:/.test(text)) return false;
    try {
      JSON.parse(`{${text.replace(/,\s*$/, '')}}`);
      return true;
    } catch {
      return false;
    }
  }

  private previousNonEmptyLine(content:string, before:number):SourceLine|undefined {
    let cursor = before;
    while (cursor > 0) {
      const end = cursor;
      const newline = content.lastIndexOf('\n', end - 1);
      const from = newline < 0 ? 0 : newline + 1;
      const text = content.slice(from, end).replace(/\r$/, '');
      if (text.trim()) return { from, to:end, text };
      cursor = newline < 0 ? 0 : newline;
    }
    return undefined;
  }

  private lineAt(content:string, offset:number):SourceLine & {number:number} {
    const safeOffset = Math.max(0, Math.min(content.length, offset));
    const lineStart = content.lastIndexOf('\n', Math.max(0, safeOffset - 1)) + 1;
    const rawEnd = content.indexOf('\n', safeOffset);
    const end = rawEnd < 0 ? content.length : rawEnd;
    return { from:lineStart, to:end, text:content.slice(lineStart, end).replace(/\r$/, ''), number:this.lineNumberAt(content, lineStart) };
  }

  private lineNumberAt(content:string, offset:number):number {
    let line = 1;
    for (let index = 0; index < offset; index++) if (content[index] === '\n') line++;
    return line;
  }

  private offsetForLineColumn(content:string, line:number, column:number):number {
    let currentLine = 1;
    let offset = 0;
    while (offset < content.length && currentLine < line) {
      if (content[offset] === '\n') currentLine++;
      offset++;
    }
    return Math.min(content.length, offset + Math.max(0, column - 1));
  }
}

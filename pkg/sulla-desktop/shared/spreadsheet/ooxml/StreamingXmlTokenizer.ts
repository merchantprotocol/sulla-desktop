// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface XmlToken {
  kind: 'start' | 'end' | 'text' | 'other';
  name: string;
  localName: string;
  attributes: Record<string, string>;
  raw: string;
  start: number;
  end: number;
  selfClosing: boolean;
}

/** Pull-based XML tokenizer. It retains source offsets for byte-preserving patches. */
export class StreamingXmlTokenizer {
  private cursor = 0;

  constructor(private readonly xml: string) {}

  next(): XmlToken | null {
    if (this.cursor >= this.xml.length) return null;
    const start = this.cursor;

    if (this.xml[this.cursor] !== '<') {
      const nextTag = this.xml.indexOf('<', this.cursor);
      this.cursor = nextTag < 0 ? this.xml.length : nextTag;

      return this.token('text', '', this.xml.slice(start, this.cursor), start, this.cursor);
    }

    if (this.xml.startsWith('<!--', this.cursor)) return this.consumeOther('-->');
    if (this.xml.startsWith('<![CDATA[', this.cursor)) return this.consumeOther(']]>');
    if (this.xml.startsWith('<?', this.cursor)) return this.consumeOther('?>');
    if (this.xml.startsWith('<!', this.cursor)) return this.consumeDeclaration();

    const end = this.findTagEnd(this.cursor);

    if (end < 0) throw new Error('Corrupt XML: unterminated tag');
    const raw = this.xml.slice(start, end + 1);
    const closing = /^<\//.test(raw);
    const selfClosing = !closing && /\/\s*>$/.test(raw);
    const content = raw.slice(closing ? 2 : 1, selfClosing ? raw.lastIndexOf('/') : -1).replace(/>$/, '').trim();
    const name = /^([^\s/>]+)/.exec(content)?.[1];

    if (!name) throw new Error('Corrupt XML: empty tag name');
    const attributes = closing ? {} : this.parseAttributes(content.slice(name.length));

    this.cursor = end + 1;

    return this.token(closing ? 'end' : 'start', name, raw, start, this.cursor, attributes, selfClosing);
  }

  static decodeEntities(text: string): string {
    return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, body: string) => {
      const lower = body.toLowerCase();

      if (lower === 'amp') return '&';
      if (lower === 'lt') return '<';
      if (lower === 'gt') return '>';
      if (lower === 'quot') return '"';
      if (lower === 'apos') return "'";
      const code = lower.startsWith('#x') ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);

      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    });
  }

  static escapeText(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  /** Encodes OOXML cell text without emitting characters XML 1.0 forbids. */
  static escapeExcelText(text: string): string {
    const escapedLiterals = text.replace(/_[xX][0-9a-fA-F]{4}_/g, (match: string): string => `_x005F_${ match.slice(1) }`);
    let encoded = '';

    for (const character of escapedLiterals) {
      const codePoint = character.codePointAt(0) ?? 0;

      if (this.isXmlForbiddenCodePoint(codePoint)) encoded += `_x${ codePoint.toString(16).toUpperCase().padStart(4, '0') }_`;
      else encoded += character;
    }

    return this.escapeText(encoded);
  }

  /** Restores Excel's _xHHHH_ cell-text escapes after XML entities are decoded. */
  static decodeExcelText(text: string): string {
    return text.replace(/_x([0-9a-fA-F]{4})_/gi, (_match: string, hex: string): string => String.fromCharCode(Number.parseInt(hex, 16)));
  }

  /** Formula text has no Excel escape representation for XML-forbidden characters. */
  static escapeFormulaText(text: string): string {
    for (const character of text) {
      const codePoint = character.codePointAt(0) ?? 0;

      if (this.isXmlForbiddenCodePoint(codePoint)) {
        throw new Error('Formula contains a character that XML cannot represent safely');
      }
    }

    return this.escapeText(text);
  }

  static escapeAttribute(text: string): string {
    return this.escapeText(text).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  private static isXmlForbiddenCodePoint(codePoint: number): boolean {
    return codePoint <= 0x08 || codePoint === 0x0b || codePoint === 0x0c
      || codePoint >= 0x0e && codePoint <= 0x1f
      || codePoint >= 0xd800 && codePoint <= 0xdfff
      || codePoint === 0xfffe || codePoint === 0xffff;
  }

  private consumeOther(terminator: string): XmlToken {
    const start = this.cursor;
    const end = this.xml.indexOf(terminator, start + 2);

    if (end < 0) throw new Error('Corrupt XML: unterminated comment or processing instruction');
    this.cursor = end + terminator.length;

    return this.token('other', '', this.xml.slice(start, this.cursor), start, this.cursor);
  }

  private consumeDeclaration(): XmlToken {
    const start = this.cursor;
    const end = this.findTagEnd(start);

    if (end < 0) throw new Error('Corrupt XML: unterminated declaration');
    this.cursor = end + 1;

    return this.token('other', '', this.xml.slice(start, this.cursor), start, this.cursor);
  }

  private findTagEnd(start: number): number {
    let quote = '';

    for (let index = start + 1; index < this.xml.length; index++) {
      const char = this.xml[index];

      if (quote) {
        if (char === quote) quote = '';
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '>') {
        return index;
      }
    }

    return -1;
  }

  private parseAttributes(input: string): Record<string, string> {
    const attributes: Record<string, string> = {};
    const pattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(input))) attributes[match[1]] = StreamingXmlTokenizer.decodeEntities(match[2] ?? match[3] ?? '');

    return attributes;
  }

  private token(
    kind: XmlToken['kind'], name: string, raw: string, start: number, end: number,
    attributes: Record<string, string> = {}, selfClosing = false,
  ): XmlToken {
    return { kind, name, localName: name.includes(':') ? name.slice(name.lastIndexOf(':') + 1) : name, attributes, raw, start, end, selfClosing };
  }
}

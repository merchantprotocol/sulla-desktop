// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// risk: data accuracy — byte decoding and EOL classification must not silently normalize a file.
import { describe, expect, it } from 'vitest';
import { DocumentLineEndings } from './DocumentLineEndings';
import { DocumentTextDecoder } from './DocumentTextDecoder';
import { documentEditorTypeIdForPath } from './editorTypes';

describe('document source integrity', () => {
  it('preserves CRLF source separators while identifying mixed separators as unsafe to edit', () => {
    // risk: data accuracy — changing a separator on edit creates whole-file version churn.
    const lineEndings = new DocumentLineEndings();
    const crlf = lineEndings.inspect('first\r\nsecond\r\n');
    expect(crlf).toEqual({ separator: '\r\n', mixed: false, hasLineBreak: true });
    expect(lineEndings.toSource('first\nsecond\n', crlf)).toBe('first\r\nsecond\r\n');
    expect(lineEndings.inspect('first\r\nsecond\n').mixed).toBe(true);
  });

  it('retains a UTF-8 BOM and marks malformed UTF-8 as non-writable fallback text', () => {
    // risk: data loss — BOM bytes and invalid input must never be silently rewritten.
    const decoder = new DocumentTextDecoder();
    const bomText = '\uFEFFfirst\r\nsecond';
    expect(decoder.decode(new TextEncoder().encode(bomText))).toEqual({ text: bomText, validUtf8: true });
    const invalid = decoder.decode(Uint8Array.from([0x66, 0x80]));
    expect(invalid.validUtf8).toBe(false);
    expect(invalid.text).toContain('\uFFFD');
  });

  it('routes .txt to plain text while keeping .sulla in the markdown editor family', () => {
    // risk: data accuracy — file extension dispatch must not apply an unrelated serializer.
    expect(documentEditorTypeIdForPath('Notes/plan.txt')).toBe('text');
    expect(documentEditorTypeIdForPath('Notes/plan.sulla')).toBe('markdown');
  });
});

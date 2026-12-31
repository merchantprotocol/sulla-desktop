// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type DecodedDocumentText = { text:string; validUtf8:boolean };

/** Decodes document bytes without stripping a UTF-8 BOM and never treats lossy fallback text as writable. */
export class DocumentTextDecoder {
  decode(bytes:Uint8Array):DecodedDocumentText {
    try {
      return { text:new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes), validUtf8:true };
    } catch {
      return { text:new TextDecoder('utf-8',{ignoreBOM:true}).decode(bytes), validUtf8:false };
    }
  }
}

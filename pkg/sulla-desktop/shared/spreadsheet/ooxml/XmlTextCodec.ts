// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Decodes and re-encodes XML while retaining its original Unicode encoding and BOM. */
export class XmlTextCodec {
  decode(bytes: Uint8Array): string {
    if (this.hasPrefix(bytes, [0xef, 0xbb, 0xbf])) return new TextDecoder('utf-8').decode(bytes);
    if (this.hasPrefix(bytes, [0xff, 0xfe])) return new TextDecoder('utf-16le').decode(bytes);
    if (this.hasPrefix(bytes, [0xfe, 0xff])) return new TextDecoder('utf-16be').decode(bytes);

    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }

  encode(text: string, original: Uint8Array): Uint8Array {
    if (this.hasPrefix(original, [0xff, 0xfe])) return this.encodeUtf16(text, false, true);
    if (this.hasPrefix(original, [0xfe, 0xff])) return this.encodeUtf16(text, true, true);
    const encoded = new TextEncoder().encode(text);

    if (!this.hasPrefix(original, [0xef, 0xbb, 0xbf])) return encoded;
    const result = new Uint8Array(encoded.length + 3);

    result.set([0xef, 0xbb, 0xbf]);
    result.set(encoded, 3);

    return result;
  }

  private encodeUtf16(text: string, bigEndian: boolean, bom: boolean): Uint8Array {
    const result = new Uint8Array(text.length * 2 + (bom ? 2 : 0));
    let offset = 0;

    if (bom) {
      result[0] = bigEndian ? 0xfe : 0xff;
      result[1] = bigEndian ? 0xff : 0xfe;
      offset = 2;
    }
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);

      result[offset++] = bigEndian ? code >>> 8 : code & 0xff;
      result[offset++] = bigEndian ? code & 0xff : code >>> 8;
    }

    return result;
  }

  private hasPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
    return prefix.every((value, index) => bytes[index] === value);
  }
}

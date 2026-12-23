// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Small RFC 4648 encoder/decoder shared by Worker-portable memory codecs. */
export class PortableBase64 {
  private readonly alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  private readonly reverse = new Map<string, number>([...this.alphabet].map((character, index) => [character, index]));

  encode(bytes: Uint8Array): string {
    let output = '';
    for (let index = 0; index < bytes.byteLength; index += 3) {
      const first = bytes[index] ?? 0;
      const second = bytes[index + 1];
      const third = bytes[index + 2];
      const triplet = (first << 16) | ((second ?? 0) << 8) | (third ?? 0);
      output += this.alphabet[(triplet >>> 18) & 0x3f];
      output += this.alphabet[(triplet >>> 12) & 0x3f];
      output += second === undefined ? '=' : this.alphabet[(triplet >>> 6) & 0x3f];
      output += third === undefined ? '=' : this.alphabet[triplet & 0x3f];
    }
    return output;
  }

  encodeUrl(bytes: Uint8Array): string {
    return this.encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  decode(value: string): Uint8Array {
    if (typeof value !== 'string' || value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
      throw new Error('Invalid base64 value');
    }
    const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
    const output = new Uint8Array((value.length / 4) * 3 - padding);
    let offset = 0;
    for (let index = 0; index < value.length; index += 4) {
      const first = this.reverse.get(value[index] ?? '') ?? 0;
      const second = this.reverse.get(value[index + 1] ?? '') ?? 0;
      const third = value[index + 2] === '=' ? 0 : (this.reverse.get(value[index + 2] ?? '') ?? 0);
      const fourth = value[index + 3] === '=' ? 0 : (this.reverse.get(value[index + 3] ?? '') ?? 0);
      const triplet = (first << 18) | (second << 12) | (third << 6) | fourth;
      if (offset < output.byteLength) output[offset++] = (triplet >>> 16) & 0xff;
      if (offset < output.byteLength) output[offset++] = (triplet >>> 8) & 0xff;
      if (offset < output.byteLength) output[offset++] = triplet & 0xff;
    }
    if (this.encode(output) !== value) throw new Error('Non-canonical base64 value');
    return output;
  }

  decodeUrl(value: string): Uint8Array {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) {
      throw new Error('Invalid base64url value');
    }
    const standard = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = standard + '='.repeat((4 - (standard.length % 4)) % 4);
    return this.decode(padded);
  }
}

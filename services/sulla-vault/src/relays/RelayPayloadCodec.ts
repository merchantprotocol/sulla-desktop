// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Byte sizing for relay payloads before they leave the vault. */
export class RelayPayloadCodec {
  static jsonBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value));
  }
}

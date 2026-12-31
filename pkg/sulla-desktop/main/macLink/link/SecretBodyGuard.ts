// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FilesPublishSanitizer } from '../../marketplace/FilesPublishSanitizer';
import { MAC_LINK_MAX_BODY_BYTES, MacLinkError } from '../MacLinkContract';

/** JSON encoding, size enforcement, and the repository's shared credential scanner. */
export class SecretBodyGuard {
  constructor(private readonly scanner: FilesPublishSanitizer = new FilesPublishSanitizer()) {}

  encode(body: unknown): { json: string; bytes: Buffer } {
    let json: string | undefined;
    try { json = JSON.stringify(body ?? null) } catch {
      throw new TypeError('MacLink body must be JSON-serializable');
    }
    if (json === undefined) throw new TypeError('MacLink body must be JSON-serializable');
    const bytes = Buffer.from(json, 'utf8');
    if (bytes.byteLength > MAC_LINK_MAX_BODY_BYTES) {
      throw new MacLinkError('body_too_large', 'Body exceeds the MacLink 512 KB limit');
    }
    if (this.scanner.scanEntry('mac-link-body.json', bytes).length > 0) {
      throw new MacLinkError('secret_detected', 'MacLink body appears to contain a credential or secret');
    }
    return { json, bytes };
  }
}

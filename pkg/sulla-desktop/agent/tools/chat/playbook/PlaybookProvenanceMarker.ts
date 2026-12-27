// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Embeds and verifies a tamper-evident SHA-256 marker on rendered Playbook HTML
 * using a DOMPurify-safe `data-playbook-sha256` attribute on `<div class="sv-root">`.
 * Any manual edit to the Playbook HTML invalidates the digest so the publisher
 * refuses to silently clobber human edits.
 */
export class PlaybookProvenanceMarker {
  private static readonly ROOT_OPEN = '<div class="sv-root">';
  private static readonly MARKER_ATTR_RE = /<div class="sv-root" data-playbook-sha256="([0-9a-f]{64})">/;

  stamp(unsignedHtml: string): string {
    const index = unsignedHtml.indexOf(PlaybookProvenanceMarker.ROOT_OPEN);
    if (index < 0) {
      throw new Error('Rendered Playbook HTML is missing the expected <div class="sv-root"> container.');
    }
    const digest = this.digest(unsignedHtml);
    return `${ unsignedHtml.slice(0, index) }<div class="sv-root" data-playbook-sha256="${ digest }">${ unsignedHtml.slice(index + PlaybookProvenanceMarker.ROOT_OPEN.length) }`;
  }

  verify(html: string): boolean {
    if (typeof html !== 'string' || !html) return false;
    const match = PlaybookProvenanceMarker.MARKER_ATTR_RE.exec(html);
    if (!match) return false;
    const embeddedDigest = match[1];
    const unsignedHtml = html.replace(match[0], PlaybookProvenanceMarker.ROOT_OPEN);
    const expectedDigest = this.digest(unsignedHtml);
    return this.equalHex(embeddedDigest, expectedDigest);
  }

  private digest(content: string): string {
    return createHash('sha256').update(content, 'utf8').digest('hex');
  }

  private equalHex(left: string, right: string): boolean {
    const a = Buffer.from(left, 'hex');
    const b = Buffer.from(right, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }
}

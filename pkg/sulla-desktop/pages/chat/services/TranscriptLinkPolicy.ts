// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Applies the shared native new-tab semantics to already-sanitized transcript
 * anchors. This only changes target/rel; it never broadens the href policy.
 */
export class TranscriptLinkPolicy {
  applyTo(root: ParentNode): void {
    root.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((anchor) => {
      anchor.setAttribute('target', '_blank');
      anchor.setAttribute('rel', 'noopener noreferrer');
    });
  }
}

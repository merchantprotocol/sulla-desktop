// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Strips Electron IPC remote-method wrapper prefixes so surfaced editor errors read cleanly.
 */
export class DocumentErrorFormatter {
  private static readonly IPC_WRAPPER_PREFIX = /^Error invoking remote method '[^']+': (?:[A-Za-z0-9_]*Error:\s*)?/;

  format(cause: unknown, fallback = 'Something went wrong.'): string {
    const raw = cause instanceof Error
      ? cause.message
      : typeof cause === 'string'
        ? cause
        : String(cause ?? '');
    let cleaned = raw.trim();

    while (DocumentErrorFormatter.IPC_WRAPPER_PREFIX.test(cleaned)) {
      cleaned = cleaned.replace(DocumentErrorFormatter.IPC_WRAPPER_PREFIX, '').trim();
    }

    return cleaned || fallback;
  }
}

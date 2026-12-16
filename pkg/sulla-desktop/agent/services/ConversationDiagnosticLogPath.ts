// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

/** Per-conversation log filename rules used to find a thread's logs in search. */
export class ConversationDiagnosticLogPath {
  static isDiagnosticFilename(filename: string): boolean {
    // Bounded `conv_<id>.log` basename language.
    return /^conv_[A-Za-z0-9._-]{1,111}\.log$/.test(filename);
  }

  /**
   * SullaLogger names channel-scoped per-conversation logs `<channel>_<id>.log`;
   * search must find them by thread and in the recency listing. `.log` only,
   * so `conv_*.jsonl` transcripts never match.
   */
  static isLegacyDiagnosticFilename(filename: string): boolean {
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}_[A-Za-z0-9._-]{1,200}\.log$/.test(filename);
  }

  static matchesLegacyConversationId(filename: string, id: string): boolean {
    if (!this.isLegacyDiagnosticFilename(filename)) return false;
    const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200) || 'unknown';
    return filename.endsWith(`_${ safeId }.log`);
  }

  static matchesConversationId(filename: string, id: string): boolean {
    if (!this.isDiagnosticFilename(filename)) return false;
    const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200) || 'unknown';
    if (safeId === id && (filename === `conv_${ safeId }.log` || filename.endsWith(`_${ safeId }.log`))) return true;
    const idDigest = createHash('sha256').update(id).digest('hex').slice(0, 32);
    return new RegExp(`-${ idDigest }-[a-f0-9]{16}\\.log$`).test(filename);
  }
}


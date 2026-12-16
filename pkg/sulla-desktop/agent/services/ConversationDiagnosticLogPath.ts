// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

/** One canonical basename rule shared by the conversation writer and its retention owner. */
export class ConversationDiagnosticLogPath {
  static isDiagnosticFilename(filename: string): boolean {
    // Only accept the bounded basename language this producer can emit. In
    // particular, a generic `conv_` prefix or an overlong filename is not
    // ownership evidence for the retention pass.
    return /^conv_[A-Za-z0-9._-]{1,111}\.log$/.test(filename);
  }

  /**
   * Pre-S5 SullaLogger named per-conversation logs `<channel>_<id>.log`. They
   * are still conversation diagnostics: search must find them and retention
   * must age them. `.log` only, so `conv_*.jsonl` transcripts never match.
   */
  static isLegacyDiagnosticFilename(filename: string): boolean {
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}_[A-Za-z0-9._-]{1,200}\.log$/.test(filename);
  }

  static matchesLegacyConversationId(filename: string, id: string): boolean {
    if (!this.isLegacyDiagnosticFilename(filename)) return false;
    const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200) || 'unknown';
    return filename.endsWith(`_${ safeId }.log`);
  }

  static basename(id: string, channel?: string | null): string {
    const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200) || 'unknown';
    const rawChannel = channel ? channel.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100) : undefined;
    const safeChannel = rawChannel?.replace(/^[^A-Za-z0-9]+/, '') || (rawChannel ? 'channel' : undefined);
    const prefix = `conv_${ safeChannel ? `${ safeChannel }_` : '' }`;
    const raw = `${ prefix }${ safeId }`;
    if (raw.length + 4 <= 120 && safeId === id && (!channel || safeChannel === channel)) return `${ raw }.log`;

    const boundedPrefix = `conv_${ safeChannel ? `${ safeChannel.slice(0, 24) }_` : '' }`;
    const idDigest = createHash('sha256').update(id).digest('hex').slice(0, 32);
    const channelDigest = createHash('sha256').update(channel ?? '').digest('hex').slice(0, 16);
    const available = Math.max(1, 120 - boundedPrefix.length - 54);
    return `${ boundedPrefix }${ safeId.slice(0, available) }-${ idDigest }-${ channelDigest }.log`;
  }

  static matchesConversationId(filename: string, id: string): boolean {
    if (!this.isDiagnosticFilename(filename)) return false;
    const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200) || 'unknown';
    if (safeId === id && (filename === `conv_${ safeId }.log` || filename.endsWith(`_${ safeId }.log`))) return true;
    const idDigest = createHash('sha256').update(id).digest('hex').slice(0, 32);
    return new RegExp(`-${ idDigest }-[a-f0-9]{16}\\.log$`).test(filename);
  }
}


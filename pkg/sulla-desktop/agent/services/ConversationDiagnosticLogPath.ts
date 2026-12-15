// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

/** One canonical basename rule shared by the conversation writer and its retention owner. */
export class ConversationDiagnosticLogPath {
  static isDiagnosticFilename(filename: string): boolean {
    return /^conv_[A-Za-z0-9._-]{1,200}\.log$/.test(filename)
      || /^[A-Za-z0-9._-]{1,100}_[A-Za-z0-9._-]{1,200}(?:-[a-f0-9]{16})?\.log$/.test(filename);
  }

  static basename(id: string, channel?: string | null): string {
    const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200) || 'unknown';
    const rawChannel = channel ? channel.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100) : undefined;
    const safeChannel = rawChannel?.replace(/^[^A-Za-z0-9]+/, '') || (rawChannel ? 'channel' : undefined);
    const raw = safeChannel ? `${ safeChannel }_${ safeId }` : `conv_${ safeId }`;
    if (raw.length + 4 <= 120) return `${ raw }.log`;

    const prefix = safeChannel ? `${ safeChannel.slice(0, 40) }_` : 'conv_';
    const digest = createHash('sha256').update(`${ channel ?? ''}\0${ id }`).digest('hex').slice(0, 16);
    const available = Math.max(1, 120 - prefix.length - digest.length - 5);
    return `${ prefix }${ safeId.slice(0, available) }-${ digest }.log`;
  }
}

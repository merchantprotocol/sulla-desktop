// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ConversationDiagnosticLogPath } from '@pkg/agent/services/ConversationDiagnosticLogPath';
import { CONVERSATION_DIAGNOSTIC_LOG_NAMES } from '@pkg/utils/DiagnosticLogFileWriter';

export interface DiagnosticLogConversationOwner {
  id: string;
  channel_id: string | null;
  status: string;
  closed_at: string | null;
}

export interface DiagnosticLogConversationOwnerRepository {
  listDiagnosticLogOwners(): Promise<readonly DiagnosticLogConversationOwner[]>;
}

export interface DiagnosticLogConversationProvenance {
  state: 'closed' | 'active' | 'protected' | 'unknown';
}

/** Resolves conversation diagnostic ownership without granting path or deletion authority. */
export class DiagnosticLogConversationOwnerPolicy {
  constructor(private readonly conversations: DiagnosticLogConversationOwnerRepository) {}

  async provenance(): Promise<Map<string, DiagnosticLogConversationProvenance> | undefined> {
    const rows = await this.conversations.listDiagnosticLogOwners();
    if (!Array.isArray(rows)) return undefined;
    const owners = new Map<string, DiagnosticLogConversationProvenance>();
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || !row.id || typeof row.status !== 'string') return undefined;
      const basename = ConversationDiagnosticLogPath.basename(row.id, row.channel_id);
      const closedAt = row.closed_at ? Date.parse(row.closed_at) : NaN;
      const state: DiagnosticLogConversationProvenance['state'] = row.status === 'active' ? 'active'
        : (row.status === 'closed' || row.status === 'archived') && Number.isFinite(closedAt) ? 'closed' : 'protected';
      owners.set(basename, owners.has(basename) ? { state: 'unknown' } : { state });
    }
    return owners;
  }

  async isClosed(basename: string): Promise<boolean> {
    if (CONVERSATION_DIAGNOSTIC_LOG_NAMES.includes(basename as (typeof CONVERSATION_DIAGNOSTIC_LOG_NAMES)[number])) return true;
    try {
      const owners = await this.provenance();
      return owners?.get(basename)?.state === 'closed';
    } catch {
      return false;
    }
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import crypto from 'crypto';

/**
 * Builds the per-turn identity the ledger dedupes on (`provider_usage_records.dedupe_key`).
 * The live path and the transcript backfill build the same key for the same turn:
 * - Codex:  `codex:<cli_session_id>:<cumulative input>:<cumulative output>` (the cumulative
 *   snapshot, before the per-turn delta is taken);
 * - Claude: `claude:<session_id>:<result uuid>`.
 * Providers without a stable turn id get a unique key per recorded event.
 */
export class UsageTurnKey {
  constructor(private readonly randomId: () => string = () => crypto.randomUUID()) {}

  codex(cliSessionId: string | null | undefined, cumulativeInput: number, cumulativeOutput: number): string | null {
    const session = this.clean(cliSessionId);
    if (!session || !Number.isSafeInteger(cumulativeInput) || !Number.isSafeInteger(cumulativeOutput)) return null;
    return `codex:${ session }:${ cumulativeInput }:${ cumulativeOutput }`;
  }

  claude(sessionId: string | null | undefined, resultUuid: string | null | undefined): string | null {
    const session = this.clean(sessionId);
    const uuid = this.clean(resultUuid);
    return session && uuid ? `claude:${ session }:${ uuid }` : null;
  }

  legacy(providerId: string, index: number, ts: string): string {
    return `legacy_blob:${ providerId }:${ index }:${ ts }`;
  }

  unique(providerId: string): string {
    return `live:${ providerId }:${ this.randomId() }`;
  }

  private clean(value: string | null | undefined): string | null {
    const text = typeof value === 'string' ? value.trim() : '';
    return text && text.length <= 200 ? text : null;
  }
}

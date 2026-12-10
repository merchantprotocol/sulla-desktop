// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import Logging from '../../utils/logging';

export type InputAcknowledgementKind = 'orchestrator' | 'agent_inbox';

export interface InputAcknowledgementDiagnosticsLogger {
  log(line: string): void;
}

/** Emits one useful missing-row diagnostic per stable input key per runtime. */
export class InputAcknowledgementDiagnostics {
  private readonly logged = new Map<string, true>();
  private static readonly MAX_LOGGED_IDS = 4_096;

  constructor(private readonly logger: InputAcknowledgementDiagnosticsLogger = Logging.perf) {}

  reportUnmatched(inputIds: readonly string[], matchedIds: readonly string[], kind: InputAcknowledgementKind): void {
    const matched = new Set(matchedIds.map(String));
    for (const inputId of new Set(inputIds.map(String).filter(Boolean))) {
      if (matched.has(inputId)) continue;
      const key = `${ kind }\u0000${ inputId }`;
      if (this.logged.has(key)) continue;
      this.logged.set(key, true);
      if (this.logged.size > InputAcknowledgementDiagnostics.MAX_LOGGED_IDS) {
        const oldest = this.logged.keys().next().value;
        if (oldest) this.logged.delete(oldest);
      }
      this.logger.log(`[InputAck] no row matched id=${ this.safeId(inputId) } kind=${ kind }`);
    }
  }

  private safeId(value: string): string {
    return value.replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 200) || 'unknown';
  }
}

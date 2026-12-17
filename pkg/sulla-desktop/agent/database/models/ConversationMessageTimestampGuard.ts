// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface TimestampGuardSqlRefs {
  existingCreatedAt: string;
  existingPayload:   string;
  incomingCreatedAt: string;
  incomingPayload:   string;
  /** SQL boolean expression for remote-bound threads (e.g. '$3'). Omit for local-only updates. */
  remoteFlag?:       string;
}

/**
 * Generates reusable SQL expressions that prevent local (non-remote)
 * conversation_messages conflict/update writes from drifting timestamps
 * forward on chat reopen or replay.
 *
 * Accepts any finite positive epoch millisecond value (> 0) so synthetic
 * timestamp fixtures work unchanged, and uses ROUND((EXTRACT(EPOCH ...) * 1000)::numeric)
 * to avoid IEEE-754 -1ms truncation against to_timestamp(ms / 1000.0).
 */
export class ConversationMessageTimestampGuard {
  private static readonly MAX_SAFE_BIGINT_MS = '9223372036854775000';

  /** Rounded positive epoch ms from a timestamptz expression, or NULL if non-positive/missing. */
  columnMsSql(timestampExpr: string): string {
    return `(CASE
      WHEN ${ timestampExpr } IS NOT NULL
      THEN CASE
        WHEN ROUND((EXTRACT(EPOCH FROM ${ timestampExpr }) * 1000)::numeric) > 0
        THEN ROUND((EXTRACT(EPOCH FROM ${ timestampExpr }) * 1000)::numeric)::bigint
        ELSE NULL
      END
      ELSE NULL
    END)`;
  }

  /** Rounded positive epoch ms from a JSONB object's numeric field, or NULL if absent/non-numeric/non-positive. */
  positivePayloadMsSql(payloadExpr: string, key: 'createdAt' | 'startedAt'): string {
    return `(CASE
      WHEN jsonb_typeof(${ payloadExpr }) = 'object'
      THEN CASE
        WHEN jsonb_typeof(${ payloadExpr }->'${ key }') = 'number'
        THEN CASE
          WHEN (${ payloadExpr }->>'${ key }')::numeric > 0
           AND (${ payloadExpr }->>'${ key }')::numeric <= ${ ConversationMessageTimestampGuard.MAX_SAFE_BIGINT_MS }
          THEN ROUND((${ payloadExpr }->>'${ key }')::numeric)::bigint
          ELSE NULL
        END
        ELSE NULL
      END
      ELSE NULL
    END)`;
  }

  /** Minimum positive epoch ms across stored created_at, stored payload.createdAt, and incoming payload.createdAt. */
  earliestMsSql(refs: TimestampGuardSqlRefs): string {
    return `LEAST(
      ${ this.columnMsSql(refs.existingCreatedAt) },
      ${ this.positivePayloadMsSql(refs.existingPayload, 'createdAt') },
      ${ this.positivePayloadMsSql(refs.incomingPayload, 'createdAt') }
    )`;
  }

  /**
   * Guarded created_at assignment: remote rows follow EXCLUDED.created_at;
   * local rows allow earlier timestamp corrections while never drifting forward.
   */
  createdAtSql(refs: TimestampGuardSqlRefs): string {
    const earliestMs = this.earliestMsSql(refs);
    const colMs = this.columnMsSql(refs.existingCreatedAt);
    const remoteBranch = refs.remoteFlag
      ? `WHEN ${ refs.remoteFlag } THEN ${ refs.incomingCreatedAt }\n      `
      : '';
    return `(CASE
      ${ remoteBranch }WHEN ${ earliestMs } IS NOT NULL
       AND ${ colMs } IS NOT NULL
       AND ${ earliestMs } < ${ colMs }
      THEN to_timestamp(${ earliestMs } / 1000.0)
      ELSE ${ refs.existingCreatedAt }
    END)`;
  }

  /** Predicate that is true only when a local row's created_at column should move strictly earlier. */
  shouldClampCreatedAtEarlierSql(refs: TimestampGuardSqlRefs): string {
    const earliestMs = this.earliestMsSql(refs);
    const colMs = this.columnMsSql(refs.existingCreatedAt);
    return `(${ earliestMs } IS NOT NULL AND ${ colMs } IS NOT NULL AND ${ earliestMs } < ${ colMs })`;
  }

  /**
   * Guarded payload expression for both SET payload = ... and WHERE payload IS DISTINCT FROM ...:
   * - Remote rows keep incomingPayload verbatim.
   * - Local object payloads clamp payload.createdAt to earliest_ms (never drifting forward,
   *   allowing earlier corrections) and clamp payload.startedAt to LEAST(startedAt, earliest_ms)
   *   for thinking/streaming/interim rows when startedAt > clamped_started_ms.
   * Applying the identical expression in SET and WHERE turns reopen-only timestamp drift into
   * a clean Postgres no-op without bumping updated_at.
   */
  payloadSql(refs: TimestampGuardSqlRefs): string {
    const earliestMs = this.earliestMsSql(refs);
    const incomingStartedAtMs = this.positivePayloadMsSql(refs.incomingPayload, 'startedAt');
    const existingStartedAtMs = this.positivePayloadMsSql(refs.existingPayload, 'startedAt');
    const clampedStartedAtMs = `LEAST(${ incomingStartedAtMs }, ${ existingStartedAtMs }, ${ earliestMs })`;
    const remoteBranch = refs.remoteFlag
      ? `WHEN ${ refs.remoteFlag } THEN ${ refs.incomingPayload }\n      `
      : '';
    return `(CASE
      ${ remoteBranch }WHEN jsonb_typeof(${ refs.incomingPayload }) <> 'object' THEN ${ refs.incomingPayload }
      WHEN ${ earliestMs } IS NULL THEN ${ refs.incomingPayload }
      ELSE ${ refs.incomingPayload }
        || CASE
             WHEN (${ refs.incomingPayload } ? 'createdAt')
               OR (jsonb_typeof(${ refs.existingPayload }) = 'object' AND ${ refs.existingPayload } ? 'createdAt')
             THEN jsonb_build_object('createdAt', ${ earliestMs })
             ELSE '{}'::jsonb
           END
        || CASE
             WHEN (${ refs.incomingPayload }->>'kind') IN ('thinking', 'streaming', 'interim')
              AND ${ incomingStartedAtMs } IS NOT NULL
              AND ${ incomingStartedAtMs } > ${ clampedStartedAtMs }
             THEN jsonb_build_object('startedAt', ${ clampedStartedAtMs })
             ELSE '{}'::jsonb
           END
    END)`;
  }
}

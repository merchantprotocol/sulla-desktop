// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface DecisionPayloadGuardSqlRefs {
  existingPayload: string;
  incomingPayload: string;
}

export interface DecisionStatusGuardSqlRefs extends DecisionPayloadGuardSqlRefs {
  existingStatus: string;
  incomingStatus: string;
}

/**
 * Generates reusable SQL expressions that prevent stale replayed `pending`
 * decision cards (`tool_approval` / `tool_question`) from overwriting an
 * already-resolved card in `conversation_messages`.
 *
 * Compatible with both PostgreSQL 16 and PGlite; preserves terminal resolution
 * fields (`decision`, `status`, `answers`, `resolutionNote`, `resolvedAt`,
 * `decidedAt`, `reason`, and missing `expiresAt`/`requestedBy`) so replayed
 * pending frames become idempotent no-ops when evaluated identically in SET and WHERE.
 */
export class ConversationDecisionPayloadGuard {
  /** True when existing row is a resolved tool_approval and incoming is pending or missing decision. */
  isPreservedResolvedApprovalSql(refs: DecisionPayloadGuardSqlRefs): string {
    return `(jsonb_typeof(${ refs.existingPayload }) = 'object'
      AND (${ refs.existingPayload }->>'kind') = 'tool_approval'
      AND COALESCE(${ refs.existingPayload }->>'decision', '') NOT IN ('', 'pending')
      AND (${ refs.incomingPayload }->>'kind') = 'tool_approval'
      AND COALESCE(${ refs.incomingPayload }->>'decision', '') IN ('', 'pending'))`;
  }

  /** True when existing row is a resolved tool_question and incoming is pending or missing status. */
  isPreservedResolvedQuestionSql(refs: DecisionPayloadGuardSqlRefs): string {
    return `(jsonb_typeof(${ refs.existingPayload }) = 'object'
      AND (${ refs.existingPayload }->>'kind') = 'tool_question'
      AND COALESCE(${ refs.existingPayload }->>'status', '') NOT IN ('', 'pending')
      AND (${ refs.incomingPayload }->>'kind') = 'tool_question'
      AND COALESCE(${ refs.incomingPayload }->>'status', '') IN ('', 'pending'))`;
  }

  /** Base object payload with stale pending resolutionError stripped when preserving a clean resolved card. */
  baseObjectPayloadSql(refs: DecisionPayloadGuardSqlRefs): string {
    const isApproval = this.isPreservedResolvedApprovalSql(refs);
    const isQuestion = this.isPreservedResolvedQuestionSql(refs);
    return `(CASE
      WHEN (${ isApproval } OR ${ isQuestion })
       AND NOT (${ refs.existingPayload } ? 'resolutionError')
      THEN ${ refs.incomingPayload } - 'resolutionError'
      ELSE ${ refs.incomingPayload }
    END)`;
  }

  /** JSONB overlay patch preserving terminal decision resolution fields from existingPayload. */
  preservePatchSql(refs: DecisionPayloadGuardSqlRefs): string {
    const isApproval = this.isPreservedResolvedApprovalSql(refs);
    const isQuestion = this.isPreservedResolvedQuestionSql(refs);
    const ex = refs.existingPayload;
    const inc = refs.incomingPayload;
    return `(CASE
      WHEN ${ isApproval } THEN jsonb_build_object('decision', ${ ex }->'decision')
        || CASE WHEN ${ ex } ? 'reason' THEN jsonb_build_object('reason', ${ ex }->'reason') ELSE '{}'::jsonb END
        || CASE WHEN ${ ex } ? 'resolvedAt' THEN jsonb_build_object('resolvedAt', ${ ex }->'resolvedAt') ELSE '{}'::jsonb END
        || CASE WHEN ${ ex } ? 'decidedAt' THEN jsonb_build_object('decidedAt', ${ ex }->'decidedAt') ELSE '{}'::jsonb END
        || CASE WHEN ${ ex } ? 'resolutionNote' THEN jsonb_build_object('resolutionNote', ${ ex }->'resolutionNote') ELSE '{}'::jsonb END
        || CASE WHEN ${ ex } ? 'resolutionError' THEN jsonb_build_object('resolutionError', ${ ex }->'resolutionError') ELSE '{}'::jsonb END
        || CASE WHEN (${ ex } ? 'requestedBy') AND NOT (${ inc } ? 'requestedBy') THEN jsonb_build_object('requestedBy', ${ ex }->'requestedBy') ELSE '{}'::jsonb END
        || CASE WHEN (${ ex } ? 'expiresAt') AND NOT (${ inc } ? 'expiresAt') THEN jsonb_build_object('expiresAt', ${ ex }->'expiresAt') ELSE '{}'::jsonb END
      WHEN ${ isQuestion } THEN jsonb_build_object('status', ${ ex }->'status')
        || CASE WHEN ${ ex } ? 'answers' THEN jsonb_build_object('answers', ${ ex }->'answers') ELSE '{}'::jsonb END
        || CASE WHEN ${ ex } ? 'resolutionNote' THEN jsonb_build_object('resolutionNote', ${ ex }->'resolutionNote') ELSE '{}'::jsonb END
        || CASE WHEN ${ ex } ? 'resolvedAt' THEN jsonb_build_object('resolvedAt', ${ ex }->'resolvedAt') ELSE '{}'::jsonb END
        || CASE WHEN ${ ex } ? 'resolutionError' THEN jsonb_build_object('resolutionError', ${ ex }->'resolutionError') ELSE '{}'::jsonb END
        || CASE WHEN (${ ex } ? 'expiresAt') AND NOT (${ inc } ? 'expiresAt') THEN jsonb_build_object('expiresAt', ${ ex }->'expiresAt') ELSE '{}'::jsonb END
      ELSE '{}'::jsonb
    END)`;
  }

  /** Guarded `conversation_messages.status` column expression so replayed pending question frames cannot downgrade column status. */
  statusSql(refs: DecisionStatusGuardSqlRefs): string {
    const isQuestion = this.isPreservedResolvedQuestionSql(refs);
    return `(CASE
      WHEN jsonb_typeof(${ refs.incomingPayload }) = 'object' AND ${ isQuestion }
      THEN COALESCE(${ refs.existingStatus }, ${ refs.existingPayload }->>'status')
      ELSE ${ refs.incomingStatus }
    END)`;
  }
}

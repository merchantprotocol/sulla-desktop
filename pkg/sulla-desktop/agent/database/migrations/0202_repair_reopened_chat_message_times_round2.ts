// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

interface IdRow {
  id: string;
}

interface ExistsRow {
  exists: boolean;
}

interface PassCounts {
  pass1: number;
  pass2: number;
  pass3: number;
  pass4: number;
  pass5: number;
  pass6: number;
}

/**
 * Round-2 repair of local chat message timestamps and displaced tail positions
 * left behind by reopened chats before the runtime timestamp guards landed.
 *
 * Runs transactionally, is compatible with both PostgreSQL 16 and PGlite, leaves
 * `updated_at` untouched, excludes remote-bound threads, and is strictly
 * idempotent (a second run updates 0 rows across all six passes).
 */
export class RepairReopenedChatMessageTimes {
  static readonly MIN_REALISTIC_MS = 1_500_000_000_000;
  static readonly MAX_REALISTIC_MS = 4_102_444_800_000;
  static readonly DRIFT_THRESHOLD_MS = 60_000;
  static readonly FALLBACK_DRIFT_THRESHOLD_MS = 1_000;

  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    await new RepairReopenedChatMessageTimes(client).repair();
  }

  /** Reopened timestamps carried no authoritative information to restore. */
  static async down(): Promise<void> {}

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async tableExists(tableName: string): Promise<boolean> {
    const { rows } = await this.client.query<ExistsRow>(
      `SELECT to_regclass($1) IS NOT NULL AS exists`,
      [tableName],
    );
    return rows[0]?.exists === true;
  }

  private nonRemoteConversationPredicate(alias: string): string {
    return `NOT EXISTS (
      SELECT 1 FROM conversation_history h
      WHERE h.id = ${ alias }.conversation_id
        AND NULLIF(h.thread_state->'thread'->'remote'->>'threadId', '') IS NOT NULL
    )`;
  }

  private realisticJsonNumberMs(objectExpr: string, key: string): string {
    return `(CASE
      WHEN jsonb_typeof(${ objectExpr }) = 'object'
      THEN CASE
        WHEN jsonb_typeof(${ objectExpr }->'${ key }') = 'number'
        THEN CASE
          WHEN (${ objectExpr }->>'${ key }')::numeric >= ${ RepairReopenedChatMessageTimes.MIN_REALISTIC_MS }
           AND (${ objectExpr }->>'${ key }')::numeric <= ${ RepairReopenedChatMessageTimes.MAX_REALISTIC_MS }
          THEN ROUND((${ objectExpr }->>'${ key }')::numeric)::bigint
          ELSE NULL
        END
        ELSE NULL
      END
      ELSE NULL
    END)`;
  }

  private realisticStepStartedAtMs(payloadExpr: string): string {
    return `(CASE
      WHEN jsonb_typeof(${ payloadExpr }) = 'object'
      THEN CASE
        WHEN jsonb_typeof(${ payloadExpr }->'meta') = 'object'
        THEN CASE
          WHEN jsonb_typeof(${ payloadExpr }->'meta'->'step') = 'object'
          THEN CASE
            WHEN jsonb_typeof(${ payloadExpr }->'meta'->'step'->'startedAt') = 'number'
            THEN CASE
              WHEN (${ payloadExpr }->'meta'->'step'->>'startedAt')::numeric >= ${ RepairReopenedChatMessageTimes.MIN_REALISTIC_MS }
               AND (${ payloadExpr }->'meta'->'step'->>'startedAt')::numeric <= ${ RepairReopenedChatMessageTimes.MAX_REALISTIC_MS }
              THEN ROUND((${ payloadExpr }->'meta'->'step'->>'startedAt')::numeric)::bigint
              ELSE NULL
            END
            ELSE NULL
          END
          ELSE NULL
        END
        ELSE NULL
      END
      ELSE NULL
    END)`;
  }

  private async repair(): Promise<void> {
    const hasMessages = await this.tableExists('conversation_messages');
    const hasHistory = await this.tableExists('conversation_history');
    if (!hasMessages || !hasHistory) return;

    const repairedIds = new Set<string>();
    const counts: PassCounts = { pass1: 0, pass2: 0, pass3: 0, pass4: 0, pass5: 0, pass6: 0 };

    if (await this.tableExists('human_decisions')) {
      const ids = await this.runPass1Decisions();
      counts.pass1 = ids.length;
      for (const id of ids) repairedIds.add(id);
    }

    const hasTranscriptTable = await this.tableExists('agent_transcript_messages');
    {
      const ids = await this.runPass2ToolReferences(hasTranscriptTable);
      counts.pass2 = ids.length;
      for (const id of ids) repairedIds.add(id);
    }

    {
      const ids = await this.runPass3ToolSteps();
      counts.pass3 = ids.length;
      for (const id of ids) repairedIds.add(id);
    }

    {
      const ids = await this.runPass4EmbeddedIdPrefix();
      counts.pass4 = ids.length;
      for (const id of ids) repairedIds.add(id);
    }

    {
      const ids = await this.runPass5ColumnFallback();
      counts.pass5 = ids.length;
      for (const id of ids) repairedIds.add(id);
    }

    counts.pass6 = await this.runPass6PositionReseating([...repairedIds]);

    console.log(
      `[DB] Repaired reopened chat message times (round 2): `
      + `pass1_decisions=${ counts.pass1 }, pass2_refs=${ counts.pass2 }, `
      + `pass3_tool_steps=${ counts.pass3 }, pass4_id_prefix=${ counts.pass4 }, `
      + `pass5_column_fallback=${ counts.pass5 }, pass6_positions=${ counts.pass6 }`,
    );
  }

  /** Pass 1: repair tool_question / tool_approval rows from authoritative human_decisions.record.createdAt. */
  private async runPass1Decisions(): Promise<string[]> {
    const payloadMsSql = this.realisticJsonNumberMs('cm.payload', 'createdAt');
    const decisionMsSql = this.realisticJsonNumberMs('hd.record', 'createdAt');
    const minMs = RepairReopenedChatMessageTimes.MIN_REALISTIC_MS;
    const maxMs = RepairReopenedChatMessageTimes.MAX_REALISTIC_MS;
    const driftMs = RepairReopenedChatMessageTimes.DRIFT_THRESHOLD_MS;

    const { rows } = await this.client.query<IdRow>(`
      WITH src AS (
        SELECT
          cm.id,
          ROUND((EXTRACT(EPOCH FROM cm.created_at) * 1000)::numeric)::bigint AS col_ms,
          ${ payloadMsSql } AS payload_ms,
          ${ decisionMsSql } AS decision_ms
        FROM conversation_messages cm
        JOIN human_decisions hd
          ON hd.id = CASE
            WHEN cm.payload->>'kind' = 'tool_question' THEN cm.payload->>'questionId'
            WHEN cm.payload->>'kind' = 'tool_approval' THEN cm.payload->>'approvalId'
            ELSE NULL
          END
        WHERE cm.deleted_at IS NULL
          AND cm.payload IS NOT NULL
          AND jsonb_typeof(cm.payload) = 'object'
          AND cm.payload->>'kind' IN ('tool_question', 'tool_approval')
          AND ${ this.nonRemoteConversationPredicate('cm') }
      ),
      targets AS (
        SELECT
          s.id,
          s.col_ms,
          s.payload_ms,
          s.decision_ms,
          CASE
            WHEN s.col_ms >= ${ minMs } AND s.col_ms <= ${ maxMs }
            THEN LEAST(s.col_ms, s.decision_ms)
            ELSE s.decision_ms
          END AS target_ms
        FROM src s
        WHERE s.decision_ms IS NOT NULL
          AND (
            s.payload_ms IS NULL
            OR s.payload_ms > s.decision_ms + ${ driftMs }
            OR s.col_ms > s.decision_ms + ${ driftMs }
          )
      )
      UPDATE conversation_messages cm
      SET created_at = CASE
            WHEN t.col_ms >= ${ minMs } AND t.col_ms <= ${ maxMs }
            THEN LEAST(cm.created_at, to_timestamp(t.decision_ms / 1000.0))
            ELSE to_timestamp(t.decision_ms / 1000.0)
          END,
          payload = jsonb_set(cm.payload, '{createdAt}', to_jsonb(t.target_ms), true)
      FROM targets t
      WHERE cm.id = t.id
        AND (
          cm.created_at IS DISTINCT FROM CASE
            WHEN t.col_ms >= ${ minMs } AND t.col_ms <= ${ maxMs }
            THEN LEAST(cm.created_at, to_timestamp(t.decision_ms / 1000.0))
            ELSE to_timestamp(t.decision_ms / 1000.0)
          END
          OR cm.payload IS DISTINCT FROM jsonb_set(cm.payload, '{createdAt}', to_jsonb(t.target_ms), true)
        )
      RETURNING cm.id
    `);
    return rows.map(row => row.id);
  }

  /**
   * Pass 2: repair inline_file_reference and pane_reference rows by correlating
   * payload.toolCallId against sibling live tool rows and (when present) indexed
   * agent_transcript_messages tool_call events scoped to affected backend threads.
   */
  private async runPass2ToolReferences(hasTranscriptTable: boolean): Promise<string[]> {
    const payloadMsSql = this.realisticJsonNumberMs('cm.payload', 'createdAt');
    const siblingPayloadMsSql = this.realisticJsonNumberMs('t.payload', 'createdAt');
    const siblingStepMsSql = this.realisticStepStartedAtMs('t.payload');
    const minMs = RepairReopenedChatMessageTimes.MIN_REALISTIC_MS;
    const maxMs = RepairReopenedChatMessageTimes.MAX_REALISTIC_MS;
    const driftMs = RepairReopenedChatMessageTimes.DRIFT_THRESHOLD_MS;

    const transcriptCtes = hasTranscriptTable
      ? `,
      affected_threads AS (
        SELECT DISTINCT backend_thread_id
        FROM target_rows
        WHERE backend_thread_id IS NOT NULL
      ),
      transcript_tool_events AS (
        SELECT
          atm.thread_id,
          COALESCE(
            NULLIF(atm.raw_event->>'toolCallId', ''),
            NULLIF(atm.raw_event->>'tool_call_id', ''),
            NULLIF(atm.raw_event->>'id', '')
          ) AS tool_call_id,
          CASE
            WHEN COALESCE(atm.event_at, atm.ingested_at) IS NOT NULL
            THEN CASE
              WHEN ROUND((EXTRACT(EPOCH FROM COALESCE(atm.event_at, atm.ingested_at)) * 1000)::numeric) >= ${ minMs }
               AND ROUND((EXTRACT(EPOCH FROM COALESCE(atm.event_at, atm.ingested_at)) * 1000)::numeric) <= ${ maxMs }
              THEN ROUND((EXTRACT(EPOCH FROM COALESCE(atm.event_at, atm.ingested_at)) * 1000)::numeric)::bigint
              ELSE NULL
            END
            ELSE NULL
          END AS event_ms
        FROM agent_transcript_messages atm
        JOIN affected_threads ath ON ath.backend_thread_id = atm.thread_id
        WHERE atm.event_type = 'tool_call'
          AND atm.raw_event IS NOT NULL
          AND jsonb_typeof(atm.raw_event) = 'object'
      ),
      transcript_tool_times AS (
        SELECT
          tr.id AS target_id,
          MIN(tte.event_ms) AS tool_ms
        FROM target_rows tr
        JOIN transcript_tool_events tte
          ON tte.thread_id = tr.backend_thread_id
         AND tte.tool_call_id = tr.tool_call_id
        WHERE tte.event_ms IS NOT NULL
        GROUP BY tr.id
      )`
      : `,
      transcript_tool_times AS (
        SELECT NULL::text AS target_id, NULL::bigint AS tool_ms WHERE FALSE
      )`;

    const { rows } = await this.client.query<IdRow>(`
      WITH target_rows AS (
        SELECT
          cm.id,
          cm.conversation_id,
          ROUND((EXTRACT(EPOCH FROM cm.created_at) * 1000)::numeric)::bigint AS col_ms,
          ${ payloadMsSql } AS payload_ms,
          cm.payload->>'toolCallId' AS tool_call_id,
          COALESCE(
            NULLIF(cm.payload->>'threadId', ''),
            NULLIF(h.thread_state->'thread'->>'backendThreadId', ''),
            h.thread_id
          ) AS backend_thread_id
        FROM conversation_messages cm
        LEFT JOIN conversation_history h ON h.id = cm.conversation_id
        WHERE cm.deleted_at IS NULL
          AND cm.payload IS NOT NULL
          AND jsonb_typeof(cm.payload) = 'object'
          AND cm.payload->>'kind' IN ('inline_file_reference', 'pane_reference')
          AND NULLIF(cm.payload->>'toolCallId', '') IS NOT NULL
          AND ${ this.nonRemoteConversationPredicate('cm') }
      ),
      sibling_tool_times AS (
        SELECT
          tr.id AS target_id,
          MIN(
            LEAST(
              CASE
                WHEN ROUND((EXTRACT(EPOCH FROM t.created_at) * 1000)::numeric) >= ${ minMs }
                 AND ROUND((EXTRACT(EPOCH FROM t.created_at) * 1000)::numeric) <= ${ maxMs }
                THEN ROUND((EXTRACT(EPOCH FROM t.created_at) * 1000)::numeric)::bigint
                ELSE NULL
              END,
              ${ siblingStepMsSql },
              ${ siblingPayloadMsSql }
            )
          ) AS tool_ms
        FROM target_rows tr
        JOIN conversation_messages t
          ON t.conversation_id = tr.conversation_id
         AND t.deleted_at IS NULL
         AND (
           t.kind = 'tool'
           OR (jsonb_typeof(t.payload) = 'object' AND t.payload->>'kind' = 'tool')
         )
         AND (
           t.tool_call_id = tr.tool_call_id
           OR (jsonb_typeof(t.payload) = 'object' AND t.payload->'toolPayloadRef'->>'toolRunId' = tr.tool_call_id)
           OR (jsonb_typeof(t.payload) = 'object' AND t.payload->'meta'->'step'->>'stepId' = tr.tool_call_id)
         )
        GROUP BY tr.id
      )
      ${ transcriptCtes },
      resolved AS (
        SELECT
          tr.id,
          tr.col_ms,
          tr.payload_ms,
          LEAST(st.tool_ms, tt.tool_ms) AS tool_ms
        FROM target_rows tr
        LEFT JOIN sibling_tool_times st ON st.target_id = tr.id
        LEFT JOIN transcript_tool_times tt ON tt.target_id = tr.id
        WHERE LEAST(st.tool_ms, tt.tool_ms) IS NOT NULL
      ),
      targets AS (
        SELECT
          r.id,
          r.col_ms,
          r.tool_ms,
          CASE
            WHEN r.col_ms >= ${ minMs } AND r.col_ms <= ${ maxMs }
            THEN LEAST(r.col_ms, r.tool_ms)
            ELSE r.tool_ms
          END AS target_ms
        FROM resolved r
        WHERE r.payload_ms IS NULL
           OR r.payload_ms > r.tool_ms + ${ driftMs }
           OR r.col_ms > r.tool_ms + ${ driftMs }
      )
      UPDATE conversation_messages cm
      SET created_at = CASE
            WHEN t.col_ms >= ${ minMs } AND t.col_ms <= ${ maxMs }
            THEN LEAST(cm.created_at, to_timestamp(t.tool_ms / 1000.0))
            ELSE to_timestamp(t.tool_ms / 1000.0)
          END,
          payload = jsonb_set(cm.payload, '{createdAt}', to_jsonb(t.target_ms), true)
      FROM targets t
      WHERE cm.id = t.id
        AND (
          cm.created_at IS DISTINCT FROM CASE
            WHEN t.col_ms >= ${ minMs } AND t.col_ms <= ${ maxMs }
            THEN LEAST(cm.created_at, to_timestamp(t.tool_ms / 1000.0))
            ELSE to_timestamp(t.tool_ms / 1000.0)
          END
          OR cm.payload IS DISTINCT FROM jsonb_set(cm.payload, '{createdAt}', to_jsonb(t.target_ms), true)
        )
      RETURNING cm.id
    `);
    return rows.map(row => row.id);
  }

  /** Pass 3: repair tool rows from payload.meta.step.startedAt. */
  private async runPass3ToolSteps(): Promise<string[]> {
    const payloadMsSql = this.realisticJsonNumberMs('cm.payload', 'createdAt');
    const stepMsSql = this.realisticStepStartedAtMs('cm.payload');
    const minMs = RepairReopenedChatMessageTimes.MIN_REALISTIC_MS;
    const maxMs = RepairReopenedChatMessageTimes.MAX_REALISTIC_MS;
    const driftMs = RepairReopenedChatMessageTimes.DRIFT_THRESHOLD_MS;

    const { rows } = await this.client.query<IdRow>(`
      WITH src AS (
        SELECT
          cm.id,
          ROUND((EXTRACT(EPOCH FROM cm.created_at) * 1000)::numeric)::bigint AS col_ms,
          ${ payloadMsSql } AS payload_ms,
          ${ stepMsSql } AS step_ms
        FROM conversation_messages cm
        WHERE cm.deleted_at IS NULL
          AND cm.payload IS NOT NULL
          AND jsonb_typeof(cm.payload) = 'object'
          AND (cm.kind = 'tool' OR cm.payload->>'kind' = 'tool')
          AND ${ this.nonRemoteConversationPredicate('cm') }
      ),
      targets AS (
        SELECT
          s.id,
          s.col_ms,
          s.step_ms,
          CASE
            WHEN s.col_ms >= ${ minMs } AND s.col_ms <= ${ maxMs }
            THEN LEAST(s.col_ms, s.step_ms)
            ELSE s.step_ms
          END AS target_ms
        FROM src s
        WHERE s.step_ms IS NOT NULL
          AND (
            s.payload_ms IS NULL
            OR s.payload_ms > s.step_ms + ${ driftMs }
            OR s.col_ms > s.step_ms + ${ driftMs }
          )
      )
      UPDATE conversation_messages cm
      SET created_at = CASE
            WHEN t.col_ms >= ${ minMs } AND t.col_ms <= ${ maxMs }
            THEN LEAST(cm.created_at, to_timestamp(t.step_ms / 1000.0))
            ELSE to_timestamp(t.step_ms / 1000.0)
          END,
          payload = jsonb_set(cm.payload, '{createdAt}', to_jsonb(t.target_ms), true)
      FROM targets t
      WHERE cm.id = t.id
        AND (
          cm.created_at IS DISTINCT FROM CASE
            WHEN t.col_ms >= ${ minMs } AND t.col_ms <= ${ maxMs }
            THEN LEAST(cm.created_at, to_timestamp(t.step_ms / 1000.0))
            ELSE to_timestamp(t.step_ms / 1000.0)
          END
          OR cm.payload IS DISTINCT FROM jsonb_set(cm.payload, '{createdAt}', to_jsonb(t.target_ms), true)
        )
      RETURNING cm.id
    `);
    return rows.map(row => row.id);
  }

  /** Pass 4: repair rows whose payload.id embeds an authoritative 13-digit epoch ms prefix. */
  private async runPass4EmbeddedIdPrefix(): Promise<string[]> {
    const payloadMsSql = this.realisticJsonNumberMs('cm.payload', 'createdAt');
    const minMs = RepairReopenedChatMessageTimes.MIN_REALISTIC_MS;
    const maxMs = RepairReopenedChatMessageTimes.MAX_REALISTIC_MS;
    const driftMs = RepairReopenedChatMessageTimes.DRIFT_THRESHOLD_MS;

    const { rows } = await this.client.query<IdRow>(`
      WITH matched AS (
        SELECT
          cm.id,
          ROUND((EXTRACT(EPOCH FROM cm.created_at) * 1000)::numeric)::bigint AS col_ms,
          ${ payloadMsSql } AS payload_ms,
          (regexp_match(cm.payload->>'id', '^(?:thinking-group:|user_|sys_)?([0-9]{13})_'))[1] AS id_prefix,
          ROUND((EXTRACT(EPOCH FROM now()) * 1000)::numeric)::bigint + ${ driftMs } AS max_now_ms
        FROM conversation_messages cm
        WHERE cm.deleted_at IS NULL
          AND cm.payload IS NOT NULL
          AND jsonb_typeof(cm.payload) = 'object'
          AND jsonb_typeof(cm.payload->'id') = 'string'
          AND ${ this.nonRemoteConversationPredicate('cm') }
      ),
      src AS (
        SELECT
          m.id,
          m.col_ms,
          m.payload_ms,
          CASE
            WHEN m.id_prefix IS NOT NULL
            THEN CASE
              WHEN m.id_prefix::bigint >= ${ minMs } AND m.id_prefix::bigint <= m.max_now_ms
              THEN m.id_prefix::bigint
              ELSE NULL
            END
            ELSE NULL
          END AS id_ms
        FROM matched m
        WHERE m.id_prefix IS NOT NULL
      ),
      targets AS (
        SELECT
          s.id,
          s.col_ms,
          s.id_ms,
          CASE
            WHEN s.col_ms >= ${ minMs } AND s.col_ms <= ${ maxMs }
            THEN LEAST(s.col_ms, s.id_ms)
            ELSE s.id_ms
          END AS target_ms
        FROM src s
        WHERE s.id_ms IS NOT NULL
          AND (
            s.payload_ms IS NULL
            OR s.payload_ms > s.id_ms + ${ driftMs }
            OR s.col_ms > s.id_ms + ${ driftMs }
          )
      )
      UPDATE conversation_messages cm
      SET created_at = CASE
            WHEN t.col_ms >= ${ minMs } AND t.col_ms <= ${ maxMs }
            THEN LEAST(cm.created_at, to_timestamp(t.id_ms / 1000.0))
            ELSE to_timestamp(t.id_ms / 1000.0)
          END,
          payload = jsonb_set(cm.payload, '{createdAt}', to_jsonb(t.target_ms), true)
      FROM targets t
      WHERE cm.id = t.id
        AND (
          cm.created_at IS DISTINCT FROM CASE
            WHEN t.col_ms >= ${ minMs } AND t.col_ms <= ${ maxMs }
            THEN LEAST(cm.created_at, to_timestamp(t.id_ms / 1000.0))
            ELSE to_timestamp(t.id_ms / 1000.0)
          END
          OR cm.payload IS DISTINCT FROM jsonb_set(cm.payload, '{createdAt}', to_jsonb(t.target_ms), true)
        )
      RETURNING cm.id
    `);
    return rows.map(row => row.id);
  }

  /**
   * Pass 5: universal created_at column fallback + startedAt clamp for
   * thinking/streaming/interim rows across all live non-remote messages.
   */
  private async runPass5ColumnFallback(): Promise<string[]> {
    const minMs = RepairReopenedChatMessageTimes.MIN_REALISTIC_MS;
    const maxMs = RepairReopenedChatMessageTimes.MAX_REALISTIC_MS;
    const thresholdMs = RepairReopenedChatMessageTimes.FALLBACK_DRIFT_THRESHOLD_MS;

    const { rows } = await this.client.query<IdRow>(`
      WITH base AS (
        SELECT
          cm.id,
          cm.payload,
          ROUND((EXTRACT(EPOCH FROM cm.created_at) * 1000)::numeric)::bigint AS col_ms
        FROM conversation_messages cm
        WHERE cm.deleted_at IS NULL
          AND cm.payload IS NOT NULL
          AND jsonb_typeof(cm.payload) = 'object'
          AND ${ this.nonRemoteConversationPredicate('cm') }
      ),
      evaluated AS (
        SELECT
          b.id,
          b.col_ms,
          CASE
            WHEN jsonb_typeof(b.payload->'createdAt') = 'number'
            THEN (b.payload->>'createdAt')::numeric <= 0
              OR (b.payload->>'createdAt')::numeric > b.col_ms + ${ thresholdMs }
            ELSE TRUE
          END AS needs_created_at_fix,
          CASE
            WHEN b.payload->>'kind' IN ('thinking', 'streaming', 'interim')
            THEN CASE
              WHEN jsonb_typeof(b.payload->'startedAt') = 'number'
              THEN (b.payload->>'startedAt')::numeric <= 0
                OR (b.payload->>'startedAt')::numeric > b.col_ms + ${ thresholdMs }
              ELSE FALSE
            END
            ELSE FALSE
          END AS needs_started_at_fix
        FROM base b
        WHERE b.col_ms >= ${ minMs } AND b.col_ms <= ${ maxMs }
      ),
      targets AS (
        SELECT
          e.id,
          e.col_ms,
          e.needs_created_at_fix,
          e.needs_started_at_fix
        FROM evaluated e
        WHERE e.needs_created_at_fix OR e.needs_started_at_fix
      )
      UPDATE conversation_messages cm
      SET payload = cm.payload
            || CASE WHEN t.needs_created_at_fix THEN jsonb_build_object('createdAt', t.col_ms) ELSE '{}'::jsonb END
            || CASE WHEN t.needs_started_at_fix THEN jsonb_build_object('startedAt', t.col_ms) ELSE '{}'::jsonb END
      FROM targets t
      WHERE cm.id = t.id
        AND cm.payload IS DISTINCT FROM (
          cm.payload
            || CASE WHEN t.needs_created_at_fix THEN jsonb_build_object('createdAt', t.col_ms) ELSE '{}'::jsonb END
            || CASE WHEN t.needs_started_at_fix THEN jsonb_build_object('startedAt', t.col_ms) ELSE '{}'::jsonb END
        )
      RETURNING cm.id
    `);
    return rows.map(row => row.id);
  }

  /**
   * Pass 6: anchor-preserving targeted position re-seating with single-outlier
   * protection and >50% clock-spike circuit breaker.
   */
  private async runPass6PositionReseating(repairedIds: string[]): Promise<number> {
    const payloadMsSql = this.realisticJsonNumberMs('cm.payload', 'createdAt');
    const driftMs = RepairReopenedChatMessageTimes.DRIFT_THRESHOLD_MS;

    const { rows } = await this.client.query<IdRow>(`
      WITH live_rows AS (
        SELECT
          cm.id,
          cm.conversation_id,
          cm.position,
          cm.seq,
          COALESCE(
            ${ payloadMsSql },
            ROUND((EXTRACT(EPOCH FROM cm.created_at) * 1000)::numeric)::bigint
          ) AS effective_ms,
          ROW_NUMBER() OVER (
            PARTITION BY cm.conversation_id
            ORDER BY cm.position ASC NULLS LAST, cm.seq ASC
          ) AS ord
        FROM conversation_messages cm
        WHERE cm.deleted_at IS NULL
          AND cm.payload IS NOT NULL
          AND jsonb_typeof(cm.payload) = 'object'
          AND ${ this.nonRemoteConversationPredicate('cm') }
      ),
      with_prev_max AS (
        SELECT
          lr.*,
          MAX(lr.effective_ms) OVER (
            PARTITION BY lr.conversation_id
            ORDER BY lr.ord ASC
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ) AS preceding_max_ms
        FROM live_rows lr
      ),
      candidate_conversations AS (
        SELECT DISTINCT conversation_id
        FROM with_prev_max
        WHERE preceding_max_ms IS NOT NULL
          AND preceding_max_ms > effective_ms + ${ driftMs }
      ),
      candidate_rows AS (
        SELECT w.*
        FROM with_prev_max w
        JOIN candidate_conversations cc ON cc.conversation_id = w.conversation_id
      ),
      flagged_rows AS (
        SELECT
          r.id,
          r.conversation_id,
          r.position,
          r.seq,
          r.effective_ms,
          COALESCE(
            (
              SELECT COUNT(*)::int
              FROM candidate_rows p
              WHERE p.conversation_id = r.conversation_id
                AND p.ord < r.ord
                AND p.effective_ms > r.effective_ms + ${ driftMs }
            ) >= 2
            OR (
              r.id = ANY($1::text[])
              AND r.preceding_max_ms IS NOT NULL
              AND r.preceding_max_ms > r.effective_ms + ${ driftMs }
            ),
            FALSE
          ) AS is_displaced
        FROM candidate_rows r
      ),
      affected_conversations AS (
        SELECT conversation_id
        FROM flagged_rows
        GROUP BY conversation_id
        HAVING COUNT(*) FILTER (WHERE is_displaced) > 0
           AND COUNT(*) FILTER (WHERE is_displaced) * 2 <= COUNT(*)
      ),
      anchored_rows AS (
        SELECT
          f.id,
          f.conversation_id,
          f.position,
          f.seq,
          f.effective_ms,
          f.is_displaced,
          MAX(CASE WHEN NOT f.is_displaced THEN f.effective_ms END) OVER (
            PARTITION BY f.conversation_id
            ORDER BY f.position ASC NULLS LAST, f.seq ASC
            ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
          ) AS anchor_ms
        FROM flagged_rows f
        JOIN affected_conversations ac ON ac.conversation_id = f.conversation_id
      ),
      ranked AS (
        SELECT
          a.id,
          (ROW_NUMBER() OVER (
            PARTITION BY a.conversation_id
            ORDER BY
              CASE WHEN a.is_displaced THEN a.effective_ms ELSE a.anchor_ms END ASC,
              CASE WHEN a.is_displaced THEN 0 ELSE 1 END ASC,
              a.position ASC NULLS LAST,
              a.seq ASC
          ) - 1)::integer AS new_position
        FROM anchored_rows a
      )
      UPDATE conversation_messages cm
      SET position = ranked.new_position
      FROM ranked
      WHERE cm.id = ranked.id
        AND cm.position IS DISTINCT FROM ranked.new_position
      RETURNING cm.id
    `, [repairedIds]);
    return rows.length;
  }
}

export const up = RepairReopenedChatMessageTimes.up;
export const down = RepairReopenedChatMessageTimes.down;

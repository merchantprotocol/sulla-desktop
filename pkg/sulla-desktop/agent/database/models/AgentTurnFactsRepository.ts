// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

import { WakeReasonClassifier } from '../../services/telemetry/WakeReasonClassifier';
import type { WakeReason } from '../../services/telemetry/TelemetryTypes';

type Queryable = Pick<PoolClient, 'query'>;

export type AgentTurnFactSource = 'live' | 'backfill';

/** The subset of a transcript row the writer can test before it is stored. */
export interface AgentTurnTerminalCandidate {
  event_type: string | null;
  raw_event: unknown;
}

/** One stored turn, as written to agent_turn_facts. */
export interface AgentTurnFact {
  turnKey: string;
  threadId: string;
  agentId: string | null;
  jobId: string | null;
  taskIndex: number | null;
  provider: string | null;
  model: string | null;
  cliSessionId: string | null;
  eventAt: string;
  wakeReason: WakeReason;
  emptyTurn: boolean;
  terminalMessageId: string;
  promptMessageId: string | null;
}

interface TerminalRow {
  id: string;
  thread_id: string;
  event_type: string;
  terminal_type: string | null;
  event_at: string;
  job_id: string | null;
  task_index: number | null;
  agent_id: string | null;
  provider: string | null;
  model: string | null;
  session_id: string | null;
  cum_input: string | null;
  cum_output: string | null;
  result_uuid: string | null;
  result_text: string | null;
  line_sha256: string;
}

interface PromptRow {
  id: string;
  prompt_text: string | null;
}

/** Resumable progress of the one-time backfill, ascending over [floorId, ceilingId). */
export interface AgentTurnFactsBackfillState {
  floorId: string;
  ceilingId: string;
  cursorId: string;
  turns: number;
  completed: boolean;
}

interface RangeRow {
  has_tool: boolean;
  has_cli: boolean;
  replies: Array<string | null> | null;
}

/** A turn is empty when it made no tool call and every reply is blank or exactly `[SILENT]`. */
export class EmptyTurnPolicy {
  isEmpty(hasToolCall: boolean, replies: ReadonlyArray<string | null | undefined>): boolean {
    if (hasToolCall) return false;
    return replies.every(reply => {
      const text = (reply ?? '').trim();
      return text === '' || text === '[SILENT]';
    });
  }
}

/**
 * Derives and stores one agent_turn_facts row per finished agent turn.
 *
 * A turn ends on a terminal transcript row: Codex `turn.completed`, Claude
 * Code `result` (both `cli_event`), or `graph_completed` for graph/API agents
 * whose run had no CLI turn inside it (a CLI-backed graph run is already
 * counted by its CLI terminal row). The turn's prompt and its tool/reply rows
 * are read from Postgres, inside the caller's transaction, so a turn that
 * spans two write batches is still seen whole.
 *
 * The turn_key is the key the usage ledger shares:
 * `codex:<session>:<cumulative input>:<cumulative output>` and
 * `claude:<session>:<result uuid>` (with the ledger's fallbacks); graph turns use `graph:<thread>:<row sha>`.
 * Inserts are ON CONFLICT DO NOTHING, so replays and the backfill are idempotent.
 */
export class AgentTurnFactsRepository {
  private static readonly cliTerminalTypes = ['turn.completed', 'result'];

  constructor(
    private readonly classifier: WakeReasonClassifier = new WakeReasonClassifier(),
    private readonly emptyTurns: EmptyTurnPolicy = new EmptyTurnPolicy(),
  ) {}

  /** Cheap pre-check so batches without a turn end never query. */
  hasTerminalCandidate(rows: readonly AgentTurnTerminalCandidate[]): boolean {
    return rows.some(row => this.isTerminal(row));
  }

  isTerminal(row: AgentTurnTerminalCandidate): boolean {
    if (row.event_type === 'graph_completed') return true;
    if (row.event_type !== 'cli_event') return false;
    const event = (row.raw_event as { event?: { type?: unknown } } | null)?.event;
    return typeof event?.type === 'string' && AgentTurnFactsRepository.cliTerminalTypes.includes(event.type);
  }

  /**
   * Records the turns that the given just-inserted transcript rows end. Runs
   * inside the transcript write transaction behind a savepoint: a failure here
   * is rolled back to the savepoint and reported, never losing transcript rows.
   */
  async recordInTransaction(
    client: Queryable,
    insertedIds: readonly string[],
    onError: (error: unknown) => void = () => {},
  ): Promise<number> {
    if (insertedIds.length === 0) return 0;
    await client.query('SAVEPOINT agent_turn_facts');
    try {
      const recorded = await this.recordForRowIds(client, insertedIds, 'live');
      await client.query('RELEASE SAVEPOINT agent_turn_facts');
      return recorded;
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT agent_turn_facts');
      await client.query('RELEASE SAVEPOINT agent_turn_facts');
      onError(error);
      return 0;
    }
  }

  /** Records the turns ended by any of these transcript row ids. */
  async recordForRowIds(client: Queryable, rowIds: readonly string[], source: AgentTurnFactSource): Promise<number> {
    if (rowIds.length === 0) return 0;
    const { rows } = await client.query<{ id: string }>(`
      SELECT id::text AS id
      FROM agent_transcript_messages
      WHERE id = ANY($1::bigint[])
        AND (
          event_type = 'graph_completed'
          OR (event_type = 'cli_event' AND ((raw_event -> 'event') ->> 'type') IN ('turn.completed', 'result'))
        )
      ORDER BY id
    `, [rowIds]);
    let recorded = 0;
    for (const row of rows) {
      const fact = await this.deriveFact(client, row.id);
      if (fact && await this.insertFact(client, fact, source)) recorded += 1;
    }
    return recorded;
  }

  /** Terminal row ids in [fromId, toId), for the bounded backfill. */
  async terminalIdsInRange(client: Queryable, fromId: string, toId: string, since: Date): Promise<string[]> {
    const { rows } = await client.query<{ id: string }>(`
      SELECT id::text AS id
      FROM agent_transcript_messages
      WHERE id >= $1::bigint AND id < $2::bigint
        AND COALESCE(event_at, ingested_at) >= $3
        AND (
          event_type = 'graph_completed'
          OR (event_type = 'cli_event' AND ((raw_event -> 'event') ->> 'type') IN ('turn.completed', 'result'))
        )
      ORDER BY id
    `, [fromId, toId, since]);
    return rows.map(row => row.id);
  }

  /**
   * The backfill's saved state, creating it on first call: the floor is the
   * oldest transcript row at or after `since`, the ceiling one past the newest
   * row now (later rows are recorded live).
   */
  async ensureBackfillState(client: Queryable, since: Date): Promise<AgentTurnFactsBackfillState> {
    await client.query(`
      INSERT INTO agent_turn_facts_backfill_state (singleton_id, floor_id, ceiling_id, cursor_id)
      SELECT 1, bounds.floor_id, bounds.ceiling_id, bounds.floor_id
      FROM (
        SELECT COALESCE((
                 SELECT m.id FROM agent_transcript_messages m
                 WHERE COALESCE(m.event_at, m.ingested_at) >= $1
                 ORDER BY m.id LIMIT 1
               ), 0) AS floor_id,
               COALESCE((SELECT max(m.id) FROM agent_transcript_messages m), 0) + 1 AS ceiling_id
      ) bounds
      ON CONFLICT (singleton_id) DO NOTHING
    `, [since]);
    const { rows: [row] } = await client.query<{
      floor_id: string; ceiling_id: string; cursor_id: string; turns: string; completed: boolean;
    }>(`
      SELECT floor_id::text AS floor_id, ceiling_id::text AS ceiling_id, cursor_id::text AS cursor_id,
             turns::text AS turns, completed_at IS NOT NULL AS completed
      FROM agent_turn_facts_backfill_state WHERE singleton_id = 1
    `);
    return {
      floorId:   row.floor_id,
      ceilingId: row.ceiling_id,
      cursorId:  row.cursor_id,
      turns:     Number(row.turns),
      completed: row.completed,
    };
  }

  /** Moves the cursor forward after a committed batch; marks completion at the ceiling. Never moves it back. */
  async advanceBackfill(client: Queryable, cursorId: string, turnsAdded: number): Promise<void> {
    await client.query(`
      UPDATE agent_turn_facts_backfill_state
      SET cursor_id = GREATEST(cursor_id, $1::bigint),
          turns = turns + $2::bigint,
          updated_at = now(),
          completed_at = CASE WHEN GREATEST(cursor_id, $1::bigint) >= ceiling_id THEN COALESCE(completed_at, now()) ELSE completed_at END
      WHERE singleton_id = 1
    `, [cursorId, turnsAdded]);
  }

  /** Late job link: turns stored before the thread's agent_job_tasks row existed get its job. */
  async linkJobTask(client: Queryable, threadId: string, jobTask: { job_id: string; task_index: number; agent_id: string | null }): Promise<void> {
    await client.query(`
      UPDATE agent_turn_facts
      SET job_id = $2, task_index = $3, agent_id = COALESCE(agent_id, $4)
      WHERE thread_id = $1 AND job_id IS NULL
    `, [threadId, jobTask.job_id, jobTask.task_index, jobTask.agent_id]);
  }

  /** Builds the fact for one terminal row, or null when the row does not end a countable turn. */
  async deriveFact(client: Queryable, terminalId: string): Promise<AgentTurnFact | null> {
    const terminal = await this.loadTerminal(client, terminalId);
    if (!terminal) return null;
    return terminal.event_type === 'graph_completed'
      ? this.deriveGraphFact(client, terminal)
      : this.deriveCliFact(client, terminal);
  }

  private async deriveCliFact(client: Queryable, terminal: TerminalRow): Promise<AgentTurnFact | null> {
    const prompt = await this.loadCliPrompt(client, terminal);
    const startId = prompt?.id ?? await this.previousCliTerminalId(client, terminal);
    const range = await this.loadRange(client, terminal.thread_id, startId, terminal.id);
    const replies = [...(range.replies ?? []), ...(terminal.terminal_type === 'result' ? [terminal.result_text] : [])];
    return this.buildFact(terminal, prompt, range.has_tool, replies, this.cliTurnKey(terminal));
  }

  private async deriveGraphFact(client: Queryable, terminal: TerminalRow): Promise<AgentTurnFact | null> {
    const { rows: [bounds] } = await client.query<{ start_id: string | null; previous_id: string | null }>(`
      SELECT started.id::text AS start_id,
             (SELECT max(m.id) FROM agent_transcript_messages m
               WHERE m.thread_id = $1 AND m.id < COALESCE(started.id, $2::bigint) AND m.event_type = 'graph_completed')::text AS previous_id
      FROM (SELECT max(m.id) AS id FROM agent_transcript_messages m
             WHERE m.thread_id = $1 AND m.id < $2::bigint AND m.event_type = 'graph_started') started
    `, [terminal.thread_id, terminal.id]);
    const startId = bounds?.start_id ?? bounds?.previous_id ?? '0';
    const range = await this.loadRange(client, terminal.thread_id, startId, terminal.id);
    // A CLI-backed graph run is counted once, by its CLI terminal row.
    if (range.has_cli) return null;
    const { rows: [prompt] } = await client.query<PromptRow>(`
      SELECT m.id::text AS id,
             CASE jsonb_typeof(m.raw_event -> 'content')
               WHEN 'string' THEN m.raw_event ->> 'content'
               WHEN 'array' THEN (
                 SELECT string_agg(part ->> 'text', E'\\n')
                 FROM jsonb_array_elements(m.raw_event -> 'content') AS part
                 WHERE part ->> 'type' = 'text'
               )
             END AS prompt_text
      FROM agent_transcript_messages m
      WHERE m.thread_id = $1 AND m.id > $2::bigint AND m.id < $3::bigint
        AND m.event_type = 'message' AND m.role = 'user'
      ORDER BY m.id DESC
      LIMIT 1
    `, [terminal.thread_id, bounds?.previous_id ?? '0', terminal.id]);
    return this.buildFact(terminal, prompt ?? null, range.has_tool, range.replies ?? [], `graph:${ terminal.thread_id }:${ terminal.line_sha256 }`);
  }

  private buildFact(
    terminal: TerminalRow,
    prompt: PromptRow | null,
    hasToolCall: boolean,
    replies: ReadonlyArray<string | null>,
    turnKey: string,
  ): AgentTurnFact {
    return {
      turnKey,
      threadId:          terminal.thread_id,
      agentId:           terminal.agent_id,
      jobId:             terminal.job_id,
      taskIndex:         terminal.task_index,
      provider:          terminal.provider,
      model:             terminal.model,
      cliSessionId:      terminal.session_id,
      eventAt:           terminal.event_at,
      wakeReason:        this.classifier.classify({ prompt: prompt?.prompt_text ?? null, hasJob: Boolean(terminal.job_id) }),
      emptyTurn:         this.emptyTurns.isEmpty(hasToolCall, replies),
      terminalMessageId: terminal.id,
      promptMessageId:   prompt?.id ?? null,
    };
  }

  /**
   * Same key as the usage ledger's dedupe_key (UsageTurnKey and ProviderUsageLedgerBackfill),
   * including its fallbacks: Codex without a session uses `thread:<thread_id>` as the
   * session; Claude without session or uuid uses `transcript:<terminal row id>`.
   */
  private cliTurnKey(terminal: TerminalRow): string {
    const session = terminal.session_id?.trim() || null;
    if (terminal.terminal_type === 'turn.completed') {
      const input = this.count(terminal.cum_input);
      const output = this.count(terminal.cum_output);
      return `codex:${ session ?? `thread:${ terminal.thread_id }` }:${ input }:${ output }`;
    }
    const uuid = terminal.result_uuid?.trim() || null;
    return session && uuid ? `claude:${ session }:${ uuid }` : `transcript:${ terminal.id }`;
  }

  /** Token counts as the ledger reads them: a non-negative safe integer, else 0. */
  private count(value: string | null): number {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  }

  private async loadTerminal(client: Queryable, terminalId: string): Promise<TerminalRow | null> {
    const { rows: [row] } = await client.query<TerminalRow>(`
      SELECT t.id::text AS id,
             t.thread_id,
             t.event_type,
             ((t.raw_event -> 'event') ->> 'type') AS terminal_type,
             COALESCE(t.event_at, t.ingested_at)::text AS event_at,
             COALESCE(t.job_id, NULLIF(t.raw_event ->> 'job_id', '')) AS job_id,
             COALESCE(t.task_index, CASE WHEN (t.raw_event ->> 'task_index') ~ '^[0-9]{1,9}$' THEN (t.raw_event ->> 'task_index')::integer END) AS task_index,
             COALESCE(t.agent_id, NULLIF(t.raw_event ->> 'agent_id', '')) AS agent_id,
             COALESCE(t.provider, NULLIF(t.raw_event ->> 'provider', '')) AS provider,
             COALESCE(t.model, NULLIF(t.raw_event ->> 'model', '')) AS model,
             COALESCE(NULLIF(t.raw_event ->> 'cli_session_id', ''), NULLIF((t.raw_event -> 'event') ->> 'session_id', '')) AS session_id,
             ((t.raw_event -> 'event') -> 'usage') ->> 'input_tokens' AS cum_input,
             ((t.raw_event -> 'event') -> 'usage') ->> 'output_tokens' AS cum_output,
             (t.raw_event -> 'event') ->> 'uuid' AS result_uuid,
             CASE WHEN jsonb_typeof((t.raw_event -> 'event') -> 'result') = 'string' THEN (t.raw_event -> 'event') ->> 'result' END AS result_text,
             t.line_sha256
      FROM agent_transcript_messages t
      WHERE t.id = $1::bigint
    `, [terminalId]);
    return row ?? null;
  }

  /**
   * Codex runs one CLI process per turn, so its turn's prompt is the latest
   * prompt row. Claude keeps stdin open and records later steers as more
   * prompt rows, so its turn starts at the first prompt after the previous
   * Claude/Codex terminal row (falling back to the latest prompt).
   */
  private async loadCliPrompt(client: Queryable, terminal: TerminalRow): Promise<PromptRow | null> {
    if (terminal.terminal_type === 'result') {
      const previousId = await this.previousCliTerminalId(client, terminal);
      const { rows: [first] } = await client.query<PromptRow>(`
        SELECT m.id::text AS id, (m.raw_event -> 'event') ->> 'prompt' AS prompt_text
        FROM agent_transcript_messages m
        WHERE m.thread_id = $1 AND m.id > $2::bigint AND m.id < $3::bigint
          AND m.event_type = 'cli_event' AND m.raw_event ->> 'direction' = 'prompt'
        ORDER BY m.id ASC
        LIMIT 1
      `, [terminal.thread_id, previousId, terminal.id]);
      if (first) return first;
    }
    const { rows: [latest] } = await client.query<PromptRow>(`
      SELECT m.id::text AS id, (m.raw_event -> 'event') ->> 'prompt' AS prompt_text
      FROM agent_transcript_messages m
      WHERE m.thread_id = $1 AND m.id < $2::bigint
        AND m.event_type = 'cli_event' AND m.raw_event ->> 'direction' = 'prompt'
      ORDER BY m.id DESC
      LIMIT 1
    `, [terminal.thread_id, terminal.id]);
    return latest ?? null;
  }

  /** Previous CLI terminal row in the thread (answered from idx_agent_transcript_cli_usage), or 0. */
  private async previousCliTerminalId(client: Queryable, terminal: TerminalRow): Promise<string> {
    const { rows: [row] } = await client.query<{ id: string }>(`
      SELECT COALESCE(max(m.id), 0)::text AS id
      FROM agent_transcript_messages m
      WHERE m.thread_id = $1 AND m.id < $2::bigint
        AND m.event_type = 'cli_event'
        AND ((m.raw_event -> 'event') ->> 'type') IN ('result', 'turn.completed')
    `, [terminal.thread_id, terminal.id]);
    return row?.id ?? '0';
  }

  /** Tool calls and reply texts strictly between two row ids of one thread. */
  private async loadRange(client: Queryable, threadId: string, afterId: string, beforeId: string): Promise<RangeRow> {
    const { rows: [row] } = await client.query<RangeRow>(`
      WITH turn_rows AS (
        SELECT m.id, m.event_type, m.role, m.raw_event, ((m.raw_event -> 'event') ->> 'type') AS cli_type
        FROM agent_transcript_messages m
        WHERE m.thread_id = $1 AND m.id > $2::bigint AND m.id < $3::bigint
      )
      SELECT
        EXISTS (
          SELECT 1 FROM turn_rows r
          WHERE r.event_type = 'tool_call'
             OR (r.event_type = 'cli_event' AND r.cli_type IN ('item.started', 'item.completed')
                 AND COALESCE(((r.raw_event -> 'event') -> 'item') ->> 'type', '') NOT IN ('agent_message', 'reasoning'))
             OR (r.event_type = 'cli_event' AND r.cli_type = 'assistant'
                 AND jsonb_typeof(((r.raw_event -> 'event') -> 'message') -> 'content') = 'array'
                 AND (((r.raw_event -> 'event') -> 'message') -> 'content') @> '[{"type":"tool_use"}]'::jsonb)
        ) AS has_tool,
        EXISTS (SELECT 1 FROM turn_rows r WHERE r.event_type = 'cli_event') AS has_cli,
        ARRAY(
          SELECT reply.text FROM (
            SELECT r.id, ((r.raw_event -> 'event') -> 'item') ->> 'text' AS text
            FROM turn_rows r
            WHERE r.event_type = 'cli_event' AND r.cli_type = 'item.completed'
              AND ((r.raw_event -> 'event') -> 'item') ->> 'type' = 'agent_message'
            UNION ALL
            SELECT r.id, block ->> 'text'
            FROM turn_rows r
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(((r.raw_event -> 'event') -> 'message') -> 'content') = 'array'
                THEN ((r.raw_event -> 'event') -> 'message') -> 'content' ELSE '[]'::jsonb END
            ) AS block
            WHERE r.event_type = 'cli_event' AND r.cli_type = 'assistant' AND block ->> 'type' = 'text'
            UNION ALL
            SELECT r.id, r.raw_event ->> 'content'
            FROM turn_rows r
            WHERE r.event_type = 'message' AND r.role = 'assistant' AND jsonb_typeof(r.raw_event -> 'content') = 'string'
          ) reply
          ORDER BY reply.id
        ) AS replies
    `, [threadId, afterId, beforeId]);
    return row ?? { has_tool: false, has_cli: false, replies: [] };
  }

  private async insertFact(client: Queryable, fact: AgentTurnFact, source: AgentTurnFactSource): Promise<boolean> {
    const result = await client.query(`
      INSERT INTO agent_turn_facts (
        turn_key, thread_id, agent_id, job_id, task_index, provider, model, cli_session_id,
        event_at, wake_reason, empty_turn, terminal_message_id, prompt_message_id, source
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10, $11, $12::bigint, $13::bigint, $14)
      ON CONFLICT (turn_key) DO NOTHING
    `, [
      fact.turnKey, fact.threadId, fact.agentId, fact.jobId, fact.taskIndex, fact.provider, fact.model,
      fact.cliSessionId, fact.eventAt, fact.wakeReason, fact.emptyTurn, fact.terminalMessageId,
      fact.promptMessageId, source,
    ]);
    return (result.rowCount ?? 0) > 0;
  }
}

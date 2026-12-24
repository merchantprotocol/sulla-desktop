// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { up as createTelemetryIndexes } from '@pkg/agent/database/migrations/0203_agent_transcript_telemetry_indexes';
import { SessionCostRepository } from '@pkg/agent/database/models/SessionCostRepository';
import { SessionTelemetryRepository } from '@pkg/agent/database/models/SessionTelemetryRepository';
import { TelemetryScopeRepository } from '@pkg/agent/database/models/TelemetryScopeRepository';
import { TelemetryWalletGuard } from '@pkg/agent/services/telemetry/TelemetryWalletGuard';
import { TestDatabase } from '../Support/TestDatabase';

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

// Adds the parent (partitioned) index name for every child partition index found in a plan.
async function addParentIndexNames(client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<{ parent: string }> }> }, names: Set<string>): Promise<void> {
  if (names.size === 0) {
    return;
  }
  const res = await client.query(
    `SELECT p.relname AS parent
       FROM pg_inherits i
       JOIN pg_class c ON c.oid = i.inhrelid
       JOIN pg_class p ON p.oid = i.inhparent
      WHERE c.relname = ANY($1::text[])`,
    [[...names]],
  );
  for (const row of res.rows) {
    names.add(row.parent);
  }
}

function collectPlanIndexNames(node: unknown, out: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  const rec = node as Record<string, unknown>;
  if (typeof rec['Index Name'] === 'string') {
    out.add(rec['Index Name']);
  }
  if (Array.isArray(rec.Plans)) {
    for (const child of rec.Plans) {
      collectPlanIndexNames(child, out);
    }
  }
  if (rec.Plan) {
    collectPlanIndexNames(rec.Plan, out);
  }
}

dbDescribe('Session telemetry real-Postgres migration 0203 EXPLAIN & repositories (T1, T2, T5, T8, T9, T11)', () => {
  const database = new TestDatabase();
  const walletGuard = new TelemetryWalletGuard();
  const walletPattern = walletGuard.originPatternSource();
  let dbClient: {
    query: <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
    withStatementTimeout: <T>(ms: number, fn: () => Promise<T>) => Promise<T>;
  };

  beforeAll(async() => {
    await database.initialize();
    dbClient = {
      query:                <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) => database.query<T>(sql, params),
      withStatementTimeout: async<T>(_ms: number, fn: () => Promise<T>) => fn(),
    };
  }, 60_000);

  afterAll(async() => database.dispose());

  // Story: Migration 0203 builds valid partial B-tree indexes that Postgres chooses for cli_event usage and tool-call queries so large job trees stay fast
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T11)
  // Why real Postgres is required: partial B-tree index creation (CONCURRENTLY) and planner index selection (EXPLAIN) can only be verified against real Postgres
  // Catches: invalid/missing migration 0203 indexes or query predicate mismatch preventing index use
  it('registers valid idx_agent_transcript_cli_usage and idx_agent_transcript_cli_tools indexes and selects them in EXPLAIN', async() => {
    // Re-running migration up() must be safely idempotent
    await createTelemetryIndexes({
      query: async(sql: string, params?: unknown[]) => ({ rows: await database.query(sql, params) }),
    } as any);

    const indexes = await database.query<{ indexname: string; valid: boolean }>(`
      SELECT
        i.indexname,
        (pi.indisvalid AND pi.indisready AND pi.indislive) AS valid
      FROM pg_indexes i
      JOIN pg_class c ON c.relname = i.indexname
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = i.schemaname
      JOIN pg_index pi ON pi.indexrelid = c.oid
      WHERE i.schemaname = current_schema()
        AND i.tablename = 'agent_transcript_messages'
        AND i.indexname IN ('idx_agent_transcript_cli_usage', 'idx_agent_transcript_cli_tools')
      ORDER BY i.indexname
    `);
    expect(indexes).toEqual([
      { indexname: 'idx_agent_transcript_cli_tools', valid: true },
      { indexname: 'idx_agent_transcript_cli_usage', valid: true },
    ]);

    const threadId = `explain-thread-${ randomUUID() }`;
    const noiseThreadId = `explain-noise-${ randomUUID() }`;
    const seedTime = '2026-12-16T17:10:00.000Z';

    // Seed usage, tool, and non-matching cli_event noise rows so the partial indexes are far smaller than full thread_type_time
    const rowsToSeed: Array<{ offset: number; eventType: string; rawEvent: Record<string, unknown> }> = [
      {
        offset:    1,
        eventType: 'cli_event',
        rawEvent:  { event: { type: 'system', subtype: 'init', model: 'claude-sonnet-4-6' } },
      },
      {
        offset:    2,
        eventType: 'cli_event',
        rawEvent:  { event: { type: 'assistant', message: { model: 'claude-sonnet-4-6', content: [{ type: 'tool_use', id: 'tu-1', name: 'exec', input: { cmd: 'ls' } }] } } },
      },
      {
        offset:    3,
        eventType: 'cli_event',
        rawEvent:  { event: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok', is_error: false }] } } },
      },
      {
        offset:    4,
        eventType: 'cli_event',
        rawEvent:  { event: { type: 'result', subtype: 'success', usage: { input_tokens: 1000, output_tokens: 200 } } },
      },
      {
        offset:    5,
        eventType: 'cli_event',
        rawEvent:  { event: { type: 'item.started', item: { id: 'cx-1', type: 'command_execution', command: 'echo 1' } } },
      },
      {
        offset:    6,
        eventType: 'cli_event',
        rawEvent:  { event: { type: 'item.completed', item: { id: 'cx-1', type: 'command_execution', command: 'echo 1', exit_code: 0, aggregated_output: '1' } } },
      },
      {
        offset:    7,
        eventType: 'cli_event',
        rawEvent:  { event: { type: 'turn.completed', usage: { input_tokens: 500, output_tokens: 100 } } },
      },
    ];

    try {
      for (const row of rowsToSeed) {
        await database.query(`
          INSERT INTO agent_transcript_messages
            (thread_id, file_identity, source_offset, line_sha256, event_at, event_type, raw_event, raw_line)
          VALUES ($1, 'f1', $2, $3, $4::timestamptz, $5, $6::jsonb, '')
        `, [threadId, row.offset, `sha-${ row.offset }`, seedTime, row.eventType, JSON.stringify(row.rawEvent)]);
      }

      // Seed 500 non-matching cli_event noise rows (400 on threadId + 100 on sibling noiseThreadId)
      // whose raw_event->'event'->>'type' does NOT match either partial index predicate, so Postgres
      // deterministically chooses idx_agent_transcript_cli_usage and idx_agent_transcript_cli_tools
      // over migration 0192's full idx_agent_transcript_thread_type_time index.
      await database.query(`
        INSERT INTO agent_transcript_messages
          (thread_id, file_identity, source_offset, line_sha256, event_at, event_type, raw_event, raw_line)
        SELECT
          CASE WHEN gs <= 400 THEN $1::text ELSE $2::text END,
          'f1',
          100 + gs,
          'noise-sha-' || gs::text,
          '2026-12-16T17:00:00.000Z'::timestamptz + (gs || ' seconds')::interval,
          'cli_event',
          jsonb_build_object('event', jsonb_build_object('type', 'stream_event', 'delta', repeat('x', 80) || gs::text)),
          ''
        FROM generate_series(1, 500) AS gs
      `, [threadId, noiseThreadId]);

      await database.query('ANALYZE agent_transcript_messages');

      // Run EXPLAIN (FORMAT JSON) with enable_seqscan = off inside a single connection transaction
      const pool = (database as unknown as { pool: Pool }).pool;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL enable_seqscan = off');

        const usageExplain = await client.query<{ 'QUERY PLAN': unknown[] }>(`
          EXPLAIN (FORMAT JSON)
          SELECT id
          FROM agent_transcript_messages
          WHERE thread_id = ANY($1::text[])
            AND event_type = 'cli_event'
            AND (
              ((raw_event -> 'event') ->> 'type') IN ('result', 'turn.completed')
              OR (
                ((raw_event -> 'event') ->> 'type') = 'system'
                AND ((raw_event -> 'event') ->> 'subtype') = 'init'
              )
            )
            AND COALESCE(event_at, ingested_at) <= $2::timestamptz
          ORDER BY COALESCE(event_at, ingested_at) ASC, id ASC
          LIMIT 100
        `, [[threadId], '2026-12-16T18:00:00.000Z']);

        const usagePlan = usageExplain.rows[0]?.['QUERY PLAN']?.[0];
        const usageIndexes = new Set<string>();
        collectPlanIndexNames(usagePlan, usageIndexes);
        // Migration 0211 partitions agent_transcript_messages: plans show child partition index names.
        await addParentIndexNames(client, usageIndexes);
        expect(
          usageIndexes.has('idx_agent_transcript_cli_usage'),
          `Expected idx_agent_transcript_cli_usage in EXPLAIN plan (got [${ [...usageIndexes].join(', ') }]): ${ JSON.stringify(usagePlan) }`,
        ).toBe(true);

        const toolsExplain = await client.query<{ 'QUERY PLAN': unknown[] }>(`
          EXPLAIN (FORMAT JSON)
          SELECT id
          FROM agent_transcript_messages
          WHERE thread_id = ANY($1::text[])
            AND event_type = 'cli_event'
            AND ((raw_event -> 'event') ->> 'type') IN ('assistant', 'user', 'item.started', 'item.completed')
            AND COALESCE(event_at, ingested_at) <= $2::timestamptz
          ORDER BY COALESCE(event_at, ingested_at) ASC, id ASC
          LIMIT 100
        `, [[threadId], '2026-12-16T18:00:00.000Z']);

        const toolsPlan = toolsExplain.rows[0]?.['QUERY PLAN']?.[0];
        const toolsIndexes = new Set<string>();
        collectPlanIndexNames(toolsPlan, toolsIndexes);
        await addParentIndexNames(client, toolsIndexes);
        expect(
          toolsIndexes.has('idx_agent_transcript_cli_tools'),
          `Expected idx_agent_transcript_cli_tools in EXPLAIN plan (got [${ [...toolsIndexes].join(', ') }]): ${ JSON.stringify(toolsPlan) }`,
        ).toBe(true);

        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    } finally {
      await database.query('DELETE FROM agent_transcript_messages WHERE thread_id = ANY($1::text[])', [[threadId, noiseThreadId]]);
    }
  });

  // Story: TelemetryScopeRepository, SessionTelemetryRepository (including walletIdSeal, chatWalletIdSeal, MF-1 alias expansion), and SessionCostRepository (including 1ms microsecond assistant fallback) execute cleanly against real Postgres and enforce SQL wallet seals
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / PR #4091 / PR #4092 (T1, T2, T5, T8, T9, MF-1)
  // Why real Postgres is required: SQL operator precedence (walletIdSeal || vs ->>), LATERAL joins, JSONB extraction, and recursive CTEs must execute on real Postgres 16
  // Catches: Postgres parse/runtime SQL errors (e.g. unparenthesized || ->> precedence), wallet-sealed rows escaping SQL, or 1ms assistant model lookup mismatches
  it('executes scope, telemetry, wallet-seal (incl. MF-1 alias expansion), and cost repository SQL queries cleanly against real Postgres', async() => {
    const suffix = randomUUID().slice(0, 8);
    const parentConvId = `conv-parent-${ suffix }`;
    const parentThreadId = `thread-parent-${ suffix }`;
    const parentBackendId = `backend-parent-${ suffix }`;
    const childJobId = `job-child-${ suffix }`;
    const childThreadId = `thread-child-${ suffix }`;
    const walletConvId = `conv-wallet-${ suffix }`;
    const walletBackendId = `backend-wallet-${ suffix }`;
    const throughIso = '2026-12-16T18:00:00.000Z';

    // Seed conversation_history (safe parent with aliases + wallet-origin conversation with alias for MF-1)
    await database.query(`
      INSERT INTO conversation_history (id, thread_id, type, title, url, status, thread_state, created_at)
      VALUES
        ($1, $2, 'chat', 'Epic B telemetry run', NULL, 'active', $3::jsonb, '2026-12-16T17:00:00.000Z'::timestamptz),
        ($4, $4, 'chat', 'Wallet balance check', 'http://localhost:4777/wallet', 'active', $5::jsonb, '2026-12-16T17:00:00.000Z'::timestamptz)
    `, [
      parentConvId,
      parentThreadId,
      JSON.stringify({ thread: { backendThreadId: parentBackendId } }),
      walletConvId,
      JSON.stringify({ thread: { backendThreadId: walletBackendId } }),
    ]);

    // Seed agent_jobs + agent_job_tasks (sync trigger populates agent_job_tasks from tasks JSONB)
    const startedMs = Date.parse('2026-12-16T17:05:00.000Z');
    const finishedMs = Date.parse('2026-12-16T17:20:00.000Z');
    await database.query(`
      INSERT INTO agent_jobs (job_id, status, task_count, parent_thread_id, parent_agent_id, tasks, created_at, finished_at)
      VALUES ($1, 'completed', 1, $2, 'coding-manager', $3::jsonb, '2026-12-16T17:04:00.000Z'::timestamptz, '2026-12-16T17:20:00.000Z'::timestamptz)
    `, [
      childJobId,
      parentThreadId,
      JSON.stringify([{
        status:     'completed',
        threadId:   childThreadId,
        agentId:    'sonnet-worker',
        label:      'Real PG test worker',
        startedAt:  String(startedMs),
        finishedAt: String(finishedMs),
      }]),
    ]);

    // Seed agent_transcript_cursors with a sealed wallet_call_id on parentThreadId
    await database.query(`
      INSERT INTO agent_transcript_cursors (thread_id, log_file, file_identity, byte_offset, skipped_wallet, wallet_call_ids)
      VALUES ($1, '/tmp/log.jsonl', 'f-parent', 100, 1, ARRAY['sealed-wallet-call-1'])
    `, [parentThreadId]);

    // Seed agent_transcript_messages:
    // - safe tool_call + wallet-call-id tool_call (must be filtered by walletIdSeal!)
    // - message row (for fetchThreadsWithTranscriptMessages MF-2)
    // - Claude assistant (with microsecond timestamp 17:10:00.123456Z) + result (17:10:00.123Z, testing 1ms tolerance!)
    // - Claude tool_use + tool_result
    // - llm_call request + response
    await database.query(`
      INSERT INTO agent_transcript_messages
        (thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role, job_id, agent_id, provider, model, raw_event, raw_line)
      VALUES
        ($1, 'f1', 1, 's1', '2026-12-16T17:01:00.000Z'::timestamptz, 'message', 'user', NULL, 'coding-manager', NULL, NULL,
          '{"content":"hello"}'::jsonb, ''),
        ($1, 'f1', 2, 's2', '2026-12-16T17:02:00.000Z'::timestamptz, 'tool_call', 'tool', NULL, 'coding-manager', NULL, NULL,
          '{"toolName":"exec","toolCallId":"safe-call-1","args":{"cmd":"ls"},"result":{"exit_code":0}}'::jsonb, ''),
        ($1, 'f1', 3, 's3', '2026-12-16T17:03:00.000Z'::timestamptz, 'tool_call', 'tool', NULL, 'coding-manager', NULL, NULL,
          '{"toolName":"exec","toolCallId":"prefix-sealed-wallet-call-1","args":{"cmd":"secret"},"result":{"ok":true}}'::jsonb, ''),
        ($2, 'f2', 1, 's4', '2026-12-16T17:10:00.123456Z'::timestamptz, 'cli_event', 'assistant', $3, 'sonnet-worker', 'claude-code', 'default',
          '{"event":{"type":"assistant","message":{"model":"claude-sonnet-4-6","content":[{"type":"tool_use","id":"tu-real-1","name":"exec","input":{"cmd":"pwd"}}]}}}'::jsonb, ''),
        ($2, 'f2', 2, 's5', '2026-12-16T17:10:00.123000Z'::timestamptz, 'cli_event', 'user', $3, 'sonnet-worker', 'claude-code', 'default',
          '{"event":{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu-real-1","content":"/workspace","is_error":false}]}}}'::jsonb, ''),
        ($2, 'f2', 3, 's6', '2026-12-16T17:10:00.123000Z'::timestamptz, 'cli_event', 'assistant', $3, 'sonnet-worker', 'claude-code', 'default',
          '{"event":{"type":"result","subtype":"success","usage":{"input_tokens":5000,"output_tokens":1000}}}'::jsonb, ''),
        ($1, 'f1', 4, 's7', '2026-12-16T17:12:00.000Z'::timestamptz, 'llm_call', 'assistant', NULL, 'coding-manager', 'antigravity', 'gemini-4-neon',
          '{"direction":"response","model":"gemini-4-neon","provider":"antigravity","promptTokens":4000,"completionTokens":500,"tokensUsed":4500}'::jsonb, '')
    `, [parentThreadId, childThreadId, childJobId]);

    // Seed conversation_messages: safe chat tool row + wallet-sealed chat tool row (tool_ prefix)
    await database.query(`
      INSERT INTO conversation_messages
        (id, conversation_id, role, kind, tool_name, tool_call_id, tool_result, created_at)
      VALUES
        ($1, $3, 'tool', 'tool_call', 'exec', 'tool_safe-chat-1', '{"ok":true}'::jsonb, '2026-12-16T17:06:00.000Z'::timestamptz),
        ($2, $3, 'tool', 'tool_call', 'exec', 'tool_sealed-wallet-call-1', '{"ok":true}'::jsonb, '2026-12-16T17:07:00.000Z'::timestamptz)
    `, [`msg-safe-${ suffix }`, `msg-wallet-${ suffix }`, parentConvId]);

    // Seed sulla_settings fallback row
    const fallbackThread = `thread-fallback-${ suffix }`;
    const fallbackKey = SessionCostRepository.settingsKeyForThread(fallbackThread);
    await database.query(`
      INSERT INTO sulla_settings (property, value) VALUES ($1, $2)
      ON CONFLICT (property) DO UPDATE SET value = EXCLUDED.value
    `, [fallbackKey, JSON.stringify({
      version:          1,
      threadId:         fallbackThread,
      providers:        ['antigravity'],
      model:            'gemini-4-neon',
      freshInputTokens: 1200,
      outputTokens:     300,
      turns:            1,
    })]);

    try {
      // 1. TelemetryScopeRepository
      const scopeRepo = new TelemetryScopeRepository(dbClient as any);
      const graph = await scopeRepo.findSeedAndDescendantGraph({
        seedIds:    [parentConvId],
        throughIso,
        depthCap:   8,
        rowCap:     500,
      });
      const graphThreads = new Set(graph.edges.map(e => e.threadId).filter(Boolean));
      expect(graphThreads.has(parentConvId)).toBe(true);
      expect(graphThreads.has(parentThreadId)).toBe(true);
      expect(graphThreads.has(parentBackendId)).toBe(true);
      expect(graphThreads.has(childThreadId)).toBe(true);

      // 2. SessionTelemetryRepository: walletIdSeal + chatWalletIdSeal + MF-1 alias expansion + MF-2 message threads
      const telemetryRepo = new SessionTelemetryRepository(dbClient as any);
      const nonCli = await telemetryRepo.fetchNonCliTranscriptEvents({
        threadIds:         [parentThreadId, childThreadId],
        throughIso,
        rowCap:            100,
        previewLimitChars: 64,
        walletPattern,
      });
      // Safe message + safe tool_call returned; prefix-sealed-wallet-call-1 blocked by SQL walletIdSeal!
      expect(nonCli.rows.map(r => r.callId).filter(Boolean)).toEqual(['safe-call-1']);

      const cliTools = await telemetryRepo.fetchCliToolEvents({
        threadIds:         [childThreadId],
        throughIso,
        rowCap:            100,
        previewLimitChars: 64,
        walletPattern,
      });
      expect(cliTools.rows.some(r => r.shape === 'claude_tool_use' && r.callId === 'tu-real-1')).toBe(true);
      expect(cliTools.rows.some(r => r.shape === 'claude_tool_result' && r.callId === 'tu-real-1')).toBe(true);

      const chatEvents = await telemetryRepo.fetchChatEvents({
        threadIds:         [parentConvId, parentThreadId],
        throughIso,
        rowCap:            100,
        previewLimitChars: 64,
        walletPattern,
      });
      // tool_safe-chat-1 returned; tool_sealed-wallet-call-1 blocked by SQL chatWalletIdSeal!
      expect(chatEvents.rows.map(r => r.callId)).toEqual(['tool_safe-chat-1']);

      const msgThreads = await telemetryRepo.fetchThreadsWithTranscriptMessages({
        threadIds: [parentThreadId, childThreadId],
        throughIso,
        walletPattern,
      });
      expect(msgThreads.threadIds.has(parentThreadId)).toBe(true);
      expect(msgThreads.threadIds.has(childThreadId)).toBe(false);

      // MF-1: querying wallet context using ONLY the backendThreadId alias expands to conversation_history and detects wallet origin!
      const walletCtx = await telemetryRepo.fetchThreadWalletContext(
        [walletBackendId],
        [],
        throughIso,
        walletPattern,
      );
      expect(walletCtx.walletOriginDetected).toBe(true);
      expect(walletCtx.aliases).toEqual(expect.arrayContaining([walletConvId, walletBackendId]));

      // 3. SessionCostRepository: CLI usage + 1ms microsecond tolerance in fetchPrecedingAssistantModels + llm_call + settings fallback
      const costRepo = new SessionCostRepository(dbClient as any);
      const cliUsage = await costRepo.fetchCliUsageEvents({
        threadIds:  [childThreadId],
        throughIso,
      });
      expect(cliUsage.rows).toHaveLength(1);
      expect(cliUsage.rows[0].cliEventType).toBe('result');

      // Microsecond-truncated ISO timestamp from result row (17:10:00.123Z) still finds assistant row at 17:10:00.123456Z via +1ms tolerance!
      const preceding = await costRepo.fetchPrecedingAssistantModels({
        targets: [{
          resultId: cliUsage.rows[0].id,
          threadId: childThreadId,
          eventAt:  cliUsage.rows[0].eventAt,
        }],
      });
      expect(preceding.rows).toEqual([{ resultId: cliUsage.rows[0].id, assistantModel: 'claude-sonnet-4-6' }]);

      const llmUsage = await costRepo.fetchLlmCallResponses({
        threadIds:  [parentThreadId],
        throughIso,
      });
      expect(llmUsage.rows).toHaveLength(1);
      expect(llmUsage.rows[0]).toMatchObject({ model: 'gemini-4-neon', promptTokens: 4000, completionTokens: 500 });

      const fallback = await costRepo.fetchSettingsThreadUsageFallback({
        threadIds: [fallbackThread],
      });
      expect(fallback.rows).toHaveLength(1);
      expect(fallback.rows[0].queriedThreadId).toBe(fallbackThread);
    } finally {
      await database.query('DELETE FROM sulla_settings WHERE property = $1', [fallbackKey]);
      await database.query('DELETE FROM agent_transcript_messages WHERE thread_id = ANY($1::text[])', [[parentThreadId, childThreadId]]);
      await database.query('DELETE FROM agent_transcript_cursors WHERE thread_id = $1', [parentThreadId]);
      await database.query('DELETE FROM agent_jobs WHERE job_id = $1', [childJobId]);
      await database.query('DELETE FROM conversation_messages WHERE conversation_id = $1', [parentConvId]);
      await database.query('DELETE FROM conversation_history WHERE id = ANY($1::text[])', [[parentConvId, walletConvId]]);
    }
  });
});

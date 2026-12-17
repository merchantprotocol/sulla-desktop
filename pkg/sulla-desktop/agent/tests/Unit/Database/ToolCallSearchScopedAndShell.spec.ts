// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Epic A ("Conversation search finds tool calls"), acceptance stories S11 and S12:
// - S11: tool filter + shell `sulla <tool>` across run_command/Bash/command_execution/exec,
//   negative false-positive rejection, prefix matching, failedOnly, and regex metacharacters.
// - S12: index-aligned scoped transcript scans (threadIds, jobId, agent, combined),
//   wallet seal (S7) and exclusions (S13) under scoped scans, exhausted cursors (key === null),
//   short-term and indexed message queries, migration 0201 up/down/idempotency/repair,
//   and EXPLAIN query-plan proof against real Postgres (SULLA_TEST_DATABASE_URL in CI).

import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { migrationsRegistry } from '@pkg/agent/database/migrations';
import { up as createAgentTranscriptTables } from '@pkg/agent/database/migrations/0183_agent_transcript_messages';
import { AgentTranscriptScopedSearchIndexes } from '@pkg/agent/database/migrations/0201_agent_transcript_scoped_search_indexes';
import { ToolCallSearchRepository, type ToolCallScanCursor, type ToolCallSearchScope } from '@pkg/agent/database/models/ToolCallSearchRepository';
import { ToolCallSearchService, type ToolCallSearchResult } from '@pkg/agent/services/ToolCallSearchService';

const WALLET_URL = 'http://127.0.0.1:4777/api/wallet/send';
const DAY = '2026-12-';
const at = (day: number, hour = 12, minute = 0) =>
  `${ DAY }${ String(day).padStart(2, '0') }T${ String(hour).padStart(2, '0') }:${ String(minute).padStart(2, '0') }:00Z`;

interface CapturedStatement {
  sql:    string;
  params: unknown[];
}

/**
 * Isolated Postgres harness: runs against the real CI Postgres 16 service
 * (SULLA_TEST_DATABASE_URL) in a disposable schema so migration 0201's
 * CONCURRENTLY DDL and EXPLAIN query plans are verified on real Postgres,
 * falling back to PGlite when no external Postgres URL is configured.
 */
class ScopedSearchDbHarness {
  readonly isRealPostgres: boolean;
  private readonly schema = `spec_search_s11_s12_${ randomUUID().replaceAll('-', '') }`;
  private admin: Pool | null = null;
  private pool: Pool | null = null;
  private pglite: PGlite | null = null;

  constructor(private readonly url = process.env.SULLA_TEST_DATABASE_URL ?? '') {
    this.isRealPostgres = Boolean(url);
  }

  async open(): Promise<void> {
    if (this.isRealPostgres) {
      this.admin = new Pool({ connectionString: this.url });
      await this.admin.query(`CREATE SCHEMA "${ this.schema }"`);
      this.pool = new Pool({ connectionString: this.url, options: `-csearch_path=${ this.schema },public` });
    } else {
      this.pglite = new PGlite();
    }
    await this.exec(`
      CREATE TABLE conversation_history (
        id TEXT PRIMARY KEY,
        thread_id TEXT,
        type TEXT NOT NULL DEFAULT 'chat',
        title TEXT,
        agent_id TEXT,
        last_active_at TIMESTAMPTZ DEFAULT now(),
        deleted_at TIMESTAMPTZ,
        thread_state JSONB
      );
      CREATE TABLE conversation_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        seq BIGINT GENERATED ALWAYS AS IDENTITY,
        role TEXT NOT NULL,
        content TEXT,
        tool_calls JSONB,
        tool_call_id TEXT,
        tool_name TEXT,
        tool_result JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        deleted_at TIMESTAMPTZ
      );
      CREATE TABLE agent_jobs (job_id TEXT PRIMARY KEY, parent_thread_id TEXT);
      CREATE TABLE agent_job_tasks (
        job_id TEXT NOT NULL,
        task_index INTEGER NOT NULL,
        thread_id TEXT,
        agent_id TEXT,
        label TEXT,
        PRIMARY KEY (job_id, task_index)
      );
    `);
    await this.exec(createAgentTranscriptTables);
    // Migration 0192's transcript B-tree indexes that scoped LATERAL scans pair with migration 0201.
    await this.exec(`
      CREATE INDEX IF NOT EXISTS idx_agent_transcript_thread_type_time
        ON agent_transcript_messages (thread_id, event_type, (COALESCE(event_at, ingested_at)), id);
      CREATE INDEX IF NOT EXISTS idx_agent_transcript_type_time
        ON agent_transcript_messages (event_type, (COALESCE(event_at, ingested_at)), id);
    `);
    await this.withClient(client => AgentTranscriptScopedSearchIndexes.up(client));
  }

  async exec(sql: string): Promise<void> {
    if (this.pool) {
      await this.pool.query(sql);
      return;
    }
    await this.pglite!.exec(sql);
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    if (this.pool) {
      return (await this.pool.query(sql, params)).rows as T[];
    }
    return (await this.pglite!.query<T>(sql, params as any[])).rows;
  }

  /** Runs a callback on a single dedicated session (required for advisory locks and CONCURRENTLY DDL). */
  async withClient<T>(fn: (client: Pick<PoolClient, 'query'>) => Promise<T>): Promise<T> {
    if (this.pool) {
      const client = await this.pool.connect();
      try {
        return await fn(client);
      } finally {
        client.release();
      }
    }
    return fn(this.pglite as unknown as Pick<PoolClient, 'query'>);
  }

  async truncateAll(): Promise<void> {
    await this.exec('TRUNCATE agent_transcript_messages, agent_transcript_cursors, conversation_history, conversation_messages, agent_jobs, agent_job_tasks');
  }

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
    if (this.admin) {
      await this.admin.query(`DROP SCHEMA IF EXISTS "${ this.schema }" CASCADE`);
      await this.admin.end();
      this.admin = null;
    }
    if (this.pglite) {
      await this.pglite.close();
      this.pglite = null;
    }
  }
}

let db: ScopedSearchDbHarness;
let tick = 0;

function createDatabaseAdapter(captured?: CapturedStatement[]) {
  let insideTimeout = false;
  return {
    query: async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
      if (!insideTimeout) throw new Error('query ran outside withStatementTimeout');
      captured?.push({ sql, params });
      return db.query<T>(sql, params);
    },
    withStatementTimeout: async <T>(_ms: number, run: () => Promise<T>): Promise<T> => {
      const previous = insideTimeout;
      insideTimeout = true;
      try { return await run() } finally { insideTimeout = previous }
    },
  };
}

function createRepository(captured?: CapturedStatement[]): ToolCallSearchRepository {
  return new ToolCallSearchRepository(createDatabaseAdapter(captured) as never);
}

function createService(captured?: CapturedStatement[]): ToolCallSearchService {
  return new ToolCallSearchService(createRepository(captured), undefined, undefined, undefined, undefined, undefined, () => 0);
}

async function runSearch(input: Record<string, unknown>, svc = createService()): Promise<ToolCallSearchResult> {
  const outcome = await svc.searchInput(input);
  if (!outcome.ok) throw new Error(`search failed: ${ outcome.message }`);
  return outcome.result;
}

async function insertTranscript(row: {
  thread: string;
  type: 'tool_call' | 'cli_event' | 'llm_call' | 'message';
  event: unknown;
  at?: string;
  job?: string | null;
  agent?: string | null;
  role?: string | null;
}): Promise<void> {
  tick += 1;
  await db.query(
    `INSERT INTO agent_transcript_messages
       (thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role, job_id, agent_id, provider, raw_event, raw_line)
     VALUES ($1, 'f', $2, 'x', $3, $4, $5, $6, $7, 'test', $8::jsonb, '')`,
    [row.thread, tick, row.at ?? at(10), row.type, row.role ?? null, row.job ?? null, row.agent ?? null, JSON.stringify(row.event)],
  );
}

const insertToolCall = (
  thread: string,
  o: { name?: string; id: string; args: unknown; result?: unknown; at?: string; job?: string | null; agent?: string | null },
) => insertTranscript({
  thread,
  type:  'tool_call',
  at:    o.at,
  job:   o.job,
  agent: o.agent,
  event: { type: 'tool_call', toolName: o.name ?? 'exec', toolCallId: o.id, args: o.args, ...(o.result === undefined ? {} : { result: o.result }) },
});

const insertClaudeUse = (
  thread: string,
  o: { id: string; name?: string; input: unknown; at?: string; job?: string | null; agent?: string | null },
) => insertTranscript({
  thread,
  type:  'cli_event',
  at:    o.at,
  job:   o.job,
  agent: o.agent,
  event: {
    type:      'cli_event',
    provider:  'claude',
    direction: 'event',
    event:     { type: 'assistant', message: { content: [{ type: 'tool_use', id: o.id, name: o.name ?? 'Bash', input: o.input }] } },
  },
});

const insertClaudeResult = (thread: string, id: string, content: string, isError: boolean, atTime?: string) => insertTranscript({
  thread,
  type:  'cli_event',
  at:    atTime,
  event: {
    type:      'cli_event',
    provider:  'claude',
    direction: 'event',
    event:     { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } },
  },
});

const insertCodexItem = (
  thread: string,
  kind: 'item.started' | 'item.completed',
  item: Record<string, unknown>,
  o: { at?: string; job?: string | null; agent?: string | null } = {},
) => insertTranscript({
  thread,
  type:  'cli_event',
  at:    o.at,
  job:   o.job,
  agent: o.agent,
  event: { type: 'cli_event', provider: 'codex', direction: 'event', event: { type: kind, item } },
});

const insertTranscriptMessage = (
  thread: string,
  content: string,
  o: { role?: string; at?: string; job?: string | null; agent?: string | null } = {},
) => insertTranscript({
  thread,
  type:  'message',
  role:  o.role ?? 'user',
  at:    o.at,
  job:   o.job,
  agent: o.agent,
  event: { type: 'message', role: o.role ?? 'user', content },
});

beforeAll(async() => {
  db = new ScopedSearchDbHarness();
  await db.open();
}, 60_000);

afterAll(async() => {
  await db.close();
});

beforeEach(async() => {
  await db.truncateAll();
  tick = 0;
});

describe('S11: tool filter with shell sulla <tool>, negative cases and regex metacharacters', () => {
  // Story: Jonathon can filter by tool name (exact or prefix, with or without failedOnly and empty query) and find shell invocations across Antigravity run_command, Claude Bash, Codex command_execution (string or array) and exec without false positives
  // Asked: 2026-12-16 · Source: ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S11)
  // Catches: run_command/CommandLine or array command_execution being missed, grep/rg/echo/partial-prefix false positives leaking in, or failedOnly dropping shell failures
  it('matches command-position sulla <tool> across run_command, Bash, Codex string/array and exec while rejecting false positives', async() => {
    // Positive invocations of sulla github/git_push in command position
    await insertToolCall('t-agy-ok', {
      id: 'agy-ok', name: 'run_command',
      args: { CommandLine: "sulla github/git_push '{\"branch\":\"main\"}'" },
      result: { success: true, output: 'pushed' }, at: at(10, 1),
    });
    await insertToolCall('t-agy-fail', {
      id: 'agy-fail', name: 'run_command',
      args: { CommandLine: "FOO=1 BAR='a b' sulla github/git_push '{\"branch\":\"feat\"}'" },
      result: { success: false, error: 'non-fast-forward' }, at: at(10, 2),
    });
    await insertClaudeUse('t-claude-fail', {
      id: 'toolu_push', name: 'Bash',
      input: { command: "cd /repo && sulla github/git_push '{\"branch\":\"fix\"}'" }, at: at(10, 3),
    });
    await insertClaudeResult('t-claude-fail', 'toolu_push', 'rejected', true, at(10, 3, 5));
    await insertCodexItem('t-codex-str', 'item.completed', {
      id: 'codex-str', type: 'command_execution',
      command: "/bin/sh -lc 'sulla github/git_push {}'",
      aggregated_output: 'ok', exit_code: 0, status: 'completed',
    }, { at: at(10, 4) });
    await insertCodexItem('t-codex-arr', 'item.completed', {
      id: 'codex-arr', type: 'command_execution',
      command: ['/bin/bash', '-lc', 'timeout 30s sulla github/git_push {}'],
      aggregated_output: 'failed', exit_code: 1, status: 'failed',
    }, { at: at(10, 5) });
    await insertToolCall('t-exec-env', {
      id: 'exec-env', name: 'exec',
      args: { command: "cd /tmp && env CI=true timeout -k 5s 30s sulla github/git_push '{}'" },
      result: { success: true, output: 'ok' }, at: at(10, 6),
    });
    await insertToolCall('t-cmd-field', {
      id: 'cmd-field', name: 'shell_command',
      args: { cmd: "sulla github/git_push '{}'" },
      result: { success: true, output: 'ok' }, at: at(10, 7),
    });

    // Another github/ tool (must match prefix 'github/', must NOT match exact 'github/git_push')
    await insertToolCall('t-prefix-pr', {
      id: 'prefix-pr', name: 'run_command',
      args: { CommandLine: "sulla github/create_pr '{\"title\":\"PR\"}'" },
      result: { success: true }, at: at(10, 8),
    });
    // Partial tool-name prefix (must NOT match 'github/git_push', MUST match 'github/')
    await insertToolCall('t-partial-extra', {
      id: 'partial-extra', name: 'run_command',
      args: { CommandLine: "sulla github/git_push_extra '{}'" },
      result: { success: true }, at: at(10, 9),
    });

    // Negative false positives (must NOT match either 'github/git_push' or 'github/')
    await insertToolCall('t-fp-grep', {
      id: 'fp-grep', name: 'run_command',
      args: { CommandLine: "grep -oE 'sulla github/git_push' /tmp/out.log" },
      result: { success: true }, at: at(10, 10),
    });
    await insertClaudeUse('t-fp-rg', {
      id: 'toolu_rg', name: 'Bash',
      input: { command: 'rg "sulla github/git_push" pkg/' }, at: at(10, 11),
    });
    await insertClaudeResult('t-fp-rg', 'toolu_rg', 'matched text', false, at(10, 11, 5));
    await insertToolCall('t-fp-echo', {
      id: 'fp-echo', name: 'exec',
      args: { command: 'echo "sulla github/git_push"' },
      result: { success: true }, at: at(10, 12),
    });
    await insertToolCall('t-fp-sh-echo', {
      id: 'fp-sh-echo', name: 'exec',
      args: { command: "sh -lc \"echo 'sulla github/git_push'\"" },
      result: { success: true }, at: at(10, 13),
    });
    await insertToolCall('t-fp-other-ns', {
      id: 'fp-other-ns', name: 'run_command',
      args: { CommandLine: "sulla memory/episodic_recall '{\"query\":\"github/git_push\"}'" },
      result: { success: true }, at: at(10, 14),
    });
    await insertToolCall('t-fp-non-shell', {
      id: 'fp-non-shell', name: 'read_file',
      args: { path: 'sulla github/git_push' },
      result: { success: true }, at: at(10, 15),
    });

    const exact = await runSearch({ tool: 'github/git_push', limit: 50 });
    expect(exact.calls.map(c => c.callId).sort()).toEqual([
      'agy-fail', 'agy-ok', 'cmd-field', 'codex-arr', 'codex-str', 'exec-env', 'toolu_push',
    ]);

    const exactFailed = await runSearch({ tool: 'github/git_push', failedOnly: true, limit: 50 });
    expect(exactFailed.calls.map(c => c.callId).sort()).toEqual(['agy-fail', 'codex-arr', 'toolu_push']);
    expect(exactFailed.calls.every(c => c.outcome === 'failed')).toBe(true);

    const prefix = await runSearch({ tool: 'github/', limit: 50 });
    expect(prefix.calls.map(c => c.callId).sort()).toEqual([
      'agy-fail', 'agy-ok', 'cmd-field', 'codex-arr', 'codex-str', 'exec-env', 'partial-extra', 'prefix-pr', 'toolu_push',
    ]);
  });

  // Story: Passing regex metacharacters in the tool filter never triggers Postgres SQLSTATE 2201B and matches literally
  // Asked: 2026-12-16 · Source: ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S11)
  // Catches: unescaped regex metacharacters crashing ~* with invalid regular expression (SQLSTATE 2201B)
  it('handles regex metacharacters in tool filter without Postgres 2201B errors', async() => {
    const weirdTool = 'a[b(c*+?.^$|\\';
    await insertToolCall('t-meta', {
      id: 'meta-direct', name: weirdTool, args: { value: 1 }, result: { success: true }, at: at(10, 1),
    });
    await insertToolCall('t-plain', {
      id: 'plain-1', name: 'run_command', args: { CommandLine: 'sulla github/git_push {}' }, result: { success: true }, at: at(10, 2),
    });

    const outcome = await createService().searchInput({ tool: weirdTool });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.notes).toEqual([]);
    expect(outcome.result.calls.map(c => c.callId)).toEqual(['meta-direct']);

    const prefixOutcome = await createService().searchInput({ tool: `${ weirdTool }/` });
    expect(prefixOutcome.ok).toBe(true);
    if (!prefixOutcome.ok) return;
    expect(prefixOutcome.result.notes).toEqual([]);
    expect(prefixOutcome.result.calls).toEqual([]);
  });
});

describe('S12: scoped scans, wallet seal, exclusions, exhausted cursors and message queries', () => {
  // Story: Scoped jobId, agent, conversationId and combined filters return only in-scope calls and messages while preserving S7 wallet seal and S13 exclusions
  // Asked: 2026-12-16 · Source: ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S12 + S7 + S13)
  // Catches: scoped LATERAL/UNION ALL scans returning out-of-scope rows, duplicating rows matched by both column and task thread, or bypassing wallet seal / exclusions
  it('scopes jobId, agent, conversationId and combined filters cleanly while keeping S7 wallet seal and S13 exclusions intact', async() => {
    await db.query(`INSERT INTO conversation_history (id, thread_id, type, title, agent_id) VALUES
      ('conv-main', 'thread-main', 'chat', 'Main thread', 'codex-sol-worker'),
      ('conv-excl', 'thread-excl', 'chat', 'Excluded parent', 'codex-sol-worker')`);
    await db.query(`INSERT INTO agent_jobs (job_id, parent_thread_id) VALUES
      ('job-alpha', 'thread-main'),
      ('job-excl-child', 'thread-excl')`);
    await db.query(`INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id, label) VALUES
      ('job-alpha', 0, 'thread-alpha-0', 'codex-sol-worker', 'Alpha worker'),
      ('job-alpha', 1, 'thread-alpha-legacy', 'codex-sol-worker', 'Alpha legacy'),
      ('job-beta', 0, 'thread-beta-0', 'sonnet-worker', 'Beta worker'),
      ('job-excl-child', 0, 'thread-excl-worker', 'codex-sol-worker', 'Excluded child')`);

    // Matches both job_id='job-alpha' AND task thread 'thread-alpha-0' -> must be deduplicated by DISTINCT ON (id)
    await insertToolCall('thread-alpha-0', {
      id: 'alpha-both', args: { command: 'scope-marker alpha-both' }, result: { success: true },
      at: at(10, 12), job: 'job-alpha', agent: 'codex-sol-worker',
    });
    // Legacy row with job_id=NULL and agent_id=NULL on task thread 'thread-alpha-legacy' -> found via agent_job_tasks branch
    await insertToolCall('thread-alpha-legacy', {
      id: 'alpha-legacy', args: { command: 'scope-marker alpha-legacy' }, result: { success: true },
      at: at(10, 10), job: null, agent: null,
    });
    // Outside time window (day 2) for job-alpha
    await insertToolCall('thread-alpha-0', {
      id: 'alpha-old', args: { command: 'scope-marker alpha-old' }, result: { success: true },
      at: at(2, 12), job: 'job-alpha', agent: 'codex-sol-worker',
    });
    // Wallet-origin call inside job-alpha & codex-sol-worker -> MUST be sealed (S7)
    await insertToolCall('thread-alpha-0', {
      id: 'alpha-wallet-url', args: { command: `curl ${ WALLET_URL } scope-marker` }, result: { success: true },
      at: at(10, 13), job: 'job-alpha', agent: 'codex-sol-worker',
    });
    // Cursor-sealed wallet call id inside job-alpha -> MUST be sealed (S7)
    await db.query(
      `INSERT INTO agent_transcript_cursors (thread_id, log_file, file_identity, wallet_call_ids)
       VALUES ('thread-alpha-0', 'l', 'f', ARRAY['alpha-wallet-cursor'])`,
    );
    await insertToolCall('thread-alpha-0', {
      id: 'alpha-wallet-cursor', args: { command: 'scope-marker plain-looking' }, result: { success: true },
      at: at(10, 14), job: 'job-alpha', agent: 'codex-sol-worker',
    });
    // Excluded descendant worker under conv-excl with agent='codex-sol-worker' -> MUST be excluded when excludeConversationIds=['conv-excl'] (S13)
    await insertToolCall('thread-excl-worker', {
      id: 'excl-worker-call', args: { command: 'scope-marker excluded' }, result: { success: true },
      at: at(10, 11), job: 'job-excl-child', agent: 'codex-sol-worker',
    });
    // Other job / other agent
    await insertToolCall('thread-beta-0', {
      id: 'beta-call', args: { command: 'scope-marker beta' }, result: { success: true },
      at: at(10, 12), job: 'job-beta', agent: 'sonnet-worker',
    });

    // Messages for scoped message search verification
    await insertTranscriptMessage('thread-alpha-0', 'scope-marker alpha message', { at: at(10, 12), job: 'job-alpha', agent: 'codex-sol-worker' });
    await insertTranscriptMessage('thread-beta-0', 'scope-marker beta message', { at: at(10, 12), job: 'job-beta', agent: 'sonnet-worker' });
    await insertTranscriptMessage('thread-excl-worker', 'scope-marker excluded message', { at: at(10, 12), job: 'job-excl-child', agent: 'codex-sol-worker' });

    // 1. Scoped by jobId
    const byJob = await runSearch({ query: 'scope-marker', jobId: 'job-alpha' });
    expect(byJob.calls.map(c => c.callId).sort()).toEqual(['alpha-both', 'alpha-legacy', 'alpha-old']);
    expect(byJob.conversations.map(c => c.thread.threadId)).toEqual(['thread-alpha-0']);

    // 2. Scoped by jobId + time window
    const byJobWindow = await runSearch({ query: 'scope-marker', jobId: 'job-alpha', since: at(5), before: at(15) });
    expect(byJobWindow.calls.map(c => c.callId).sort()).toEqual(['alpha-both', 'alpha-legacy']);

    // 3. Scoped by agent + S13 exclusion
    const byAgent = await runSearch({ query: 'scope-marker', agent: 'codex-sol-worker', excludeConversationIds: ['conv-excl'] });
    expect(byAgent.calls.map(c => c.callId).sort()).toEqual(['alpha-both', 'alpha-legacy', 'alpha-old']);
    expect(byAgent.conversations.map(c => c.thread.threadId)).toEqual(['thread-alpha-0']);

    // 4. Scoped by conversationId (task thread)
    const byConv = await runSearch({ query: 'scope-marker', conversationId: 'thread-alpha-0' });
    expect(byConv.calls.map(c => c.callId).sort()).toEqual(['alpha-both', 'alpha-old']);
    expect(byConv.conversations.map(c => c.thread.threadId)).toEqual(['thread-alpha-0']);

    // 5. Combined filters: conversationId + jobId + agent + since/before
    const combined = await runSearch({
      query:          'scope-marker',
      conversationId: 'thread-alpha-0',
      jobId:          'job-alpha',
      agent:          'codex-sol-worker',
      since:          at(5),
      before:         at(15),
    });
    expect(combined.calls.map(c => c.callId)).toEqual(['alpha-both']);
    expect(combined.conversations.map(c => c.thread.threadId)).toEqual(['thread-alpha-0']);
  });

  // Story: Exhausted transcript scan cursors (key === null) and short-term vs indexed message searches execute with zero bind-parameter errors
  // Asked: 2026-12-16 · Source: ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S12)
  // Catches: WHERE FALSE emitting unused bind parameters, or unconditional chatScanRows parameter binding failing on short-term/stop-word message searches
  it('handles exhausted cursors (key === null) and both short-term and indexed message queries with zero bind errors', async() => {
    await db.query(`INSERT INTO conversation_history (id, thread_id, type, title, agent_id) VALUES ('conv-m', 'thread-m', 'chat', 'Msg chat', 'worker-m')`);
    await db.query(`INSERT INTO conversation_messages (id, conversation_id, role, content, created_at) VALUES ('cm-1', 'conv-m', 'user', 'ab the deploy-token ok', $1)`, [at(10, 12)]);
    await insertToolCall('thread-m', { id: 'tc-1', args: { command: 'echo 1' }, result: { success: true }, at: at(10, 1), job: 'job-m', agent: 'worker-m' });
    await insertClaudeUse('thread-m', { id: 'toolu_m1', input: { command: 'echo 2' }, at: at(10, 2), job: 'job-m', agent: 'worker-m' });
    await insertTranscriptMessage('thread-m', 'ab the deploy-token transcript', { at: at(10, 12), job: 'job-m', agent: 'worker-m' });

    const repo = createRepository();
    const scopes: ToolCallSearchScope[] = [
      { terms: [] },
      { terms: [], threadIds: ['thread-m'] },
      { terms: [], jobId: 'job-m' },
      { terms: [], agent: 'worker-m' },
    ];

    // Fully exhausted cursor across all 4 transcript scan modes
    const allExhausted: ToolCallScanCursor = { toolCall: null, cli: null, llm: null };
    for (const scope of scopes) {
      const page = await repo.searchTranscriptCalls(scope, { cursor: allExhausted, chunkRows: 10 });
      expect(page.rows).toEqual([]);
      expect(page.exhausted).toBe(true);
      expect(page.next).toEqual({ toolCall: null, cli: null, llm: null });
    }

    // Mixed exhausted + active cursor across all 4 scan modes
    const mixedCursor: ToolCallScanCursor = { toolCall: null, cli: { at: at(10, 5), id: '999999999' }, llm: null };
    for (const scope of scopes) {
      const page = await repo.searchTranscriptCalls(scope, { cursor: mixedCursor, chunkRows: 10 });
      expect(page.rows.map(r => r.callId)).toEqual(['toolu_m1']);
      expect(page.next.toolCall).toBeNull();
      expect(page.next.llm).toBeNull();
    }

    // Short-term (indexed = false: 'ab', stop-word 'the') AND indexed (indexed = true: 'deploy-token') message queries across all scopes
    for (const scopeBase of scopes) {
      const shortPage = await repo.searchMessages({ ...scopeBase, messageTerms: ['ab'] }, WALLET_URL);
      expect(shortPage.rows.length).toBeGreaterThanOrEqual(1);

      const stopWordPage = await repo.searchMessages({ ...scopeBase, messageTerms: ['the'] }, WALLET_URL);
      expect(stopWordPage.rows.length).toBeGreaterThanOrEqual(1);

      const indexedPage = await repo.searchMessages({ ...scopeBase, messageTerms: ['deploy-token'] }, WALLET_URL);
      expect(indexedPage.rows.length).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('S12: migration 0201 lifecycle and real-Postgres EXPLAIN query plans', () => {
  // Story: Migration 0201 is registered non-transactionally, applies and rolls back cleanly without touching data, repairs invalid remnants and releases its advisory lock on error
  // Asked: 2026-12-16 · Source: ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S12)
  // Catches: migration 0201 wrapped in a transaction, broken CONCURRENTLY DDL, non-idempotent up/down, or leaked advisory locks
  it('registers migration 0201 as non-transactional and applies, reverses, repairs and unlocks cleanly', async() => {
    const entry = migrationsRegistry.find(m => m.name === '0201_agent_transcript_scoped_search_indexes');
    expect(entry).toBeDefined();
    expect('transactional' in entry! && entry.transactional).toBe(false);

    await insertToolCall('t-mig', { id: 'm1', args: { command: 'hi' }, job: 'job-mig', agent: 'agent-mig' });
    await insertToolCall('t-mig', { id: 'm2', args: { command: 'hi2' }, job: 'job-mig', agent: 'agent-mig' });

    const expectedIndexes = [
      'idx_agent_transcript_job_type_time',
      'idx_agent_transcript_agent_type_time',
      'idx_agent_job_tasks_agent_job',
    ];

    const listValidIndexes = async() => {
      const rows = await db.query<{ name: string; valid: boolean }>(`
        SELECT c.relname AS name, (i.indisvalid AND i.indisready AND i.indislive) AS valid
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND c.relname = ANY($1::text[])
        ORDER BY c.relname
      `, [expectedIndexes]);
      return rows;
    };

    // Idempotent up
    await db.withClient(client => AgentTranscriptScopedSearchIndexes.up(client));
    await db.withClient(client => AgentTranscriptScopedSearchIndexes.up(client));
    expect(await listValidIndexes()).toEqual(expectedIndexes.slice().sort().map(name => ({ name, valid: true })));

    // Idempotent down leaves table data intact
    await db.withClient(client => AgentTranscriptScopedSearchIndexes.down(client));
    await db.withClient(client => AgentTranscriptScopedSearchIndexes.down(client));
    expect(await listValidIndexes()).toEqual([]);
    expect((await db.query<{ n: number }>('SELECT count(*)::int AS n FROM agent_transcript_messages'))[0].n).toBe(2);

    // Create an invalid CONCURRENTLY remnant via unique collision, then verify up() drops and rebuilds it validly
    await db.withClient(async(client) => {
      await expect(client.query(
        'CREATE UNIQUE INDEX CONCURRENTLY idx_agent_transcript_job_type_time ON agent_transcript_messages (event_type)',
      )).rejects.toMatchObject({ code: '23505' });
    });
    const invalidRow = (await listValidIndexes()).find(r => r.name === 'idx_agent_transcript_job_type_time');
    expect(invalidRow).toEqual({ name: 'idx_agent_transcript_job_type_time', valid: false });

    await db.withClient(client => AgentTranscriptScopedSearchIndexes.up(client));
    expect(await listValidIndexes()).toEqual(expectedIndexes.slice().sort().map(name => ({ name, valid: true })));

    // Verify advisory lock is always released when CREATE INDEX throws
    const queries: string[] = [];
    const failingClient = {
      query: vi.fn(async(sql: string) => {
        queries.push(sql);
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
        if (sql.includes('FROM pg_index')) return { rows: [] };
        if (sql.includes('CREATE INDEX CONCURRENTLY')) throw new Error('synthetic index failure');
        return { rows: [] };
      }),
    };
    await expect(AgentTranscriptScopedSearchIndexes.up(failingClient as never)).rejects.toThrow('synthetic index failure');
    expect(queries.at(-1)).toContain('pg_advisory_unlock');
  });

  // Story: Scoped jobId, threadIds and agent transcript scans use index-aligned scans (0192 + 0201) rather than full-table sequential scans
  // Asked: 2026-12-16 · Source: ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S12)
  // Catches: scoped transcript scan SQL drifting off the partial B-tree indexes and falling back to unindexed Seq Scan on agent_transcript_messages
  it('plans scoped threadIds, jobId and agent transcript scans using index-aligned scans without Seq Scan on agent_transcript_messages', async() => {
    // Seed 4,000 noise rows across 100 threads/jobs/agents and 1,000 task rows so Postgres naturally prefers index plans.
    await db.exec(`
      INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id, label)
      SELECT 'job-noise-' || (g % 250), g / 250, 'thread-noise-' || (g % 100), 'agent-noise-' || (g % 100), 'Noise task ' || repeat('n', 80) || g
      FROM generate_series(1, 1000) g;

      INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id, label) VALUES
        ('job-plan-target', 0, 'thread-plan-job-task', 'agent-other', 'Target job task'),
        ('job-plan-agent-legacy', 0, 'thread-plan-agent-legacy', 'agent-plan-target', 'Target agent legacy task');

      INSERT INTO agent_transcript_messages
        (thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role, job_id, agent_id, provider, raw_event, raw_line)
      SELECT
        'thread-noise-' || (g % 100),
        'f',
        g,
        'x',
        '2026-12-01T00:00:00Z'::timestamptz + (g || ' seconds')::interval,
        (ARRAY['tool_call', 'cli_event', 'llm_call', 'message'])[(g % 4) + 1],
        CASE WHEN g % 4 = 3 THEN 'user' ELSE NULL END,
        'job-noise-' || (g % 250),
        'agent-noise-' || (g % 100),
        'test',
        jsonb_build_object(
          'type', (ARRAY['tool_call', 'cli_event', 'llm_call', 'message'])[(g % 4) + 1],
          'toolName', 'exec',
          'toolCallId', 'noise-' || g,
          'content', 'noise message payload padding ' || repeat('a', 80) || g,
          'args', jsonb_build_object('command', 'echo noise padding ' || repeat('b', 80) || g)
        ),
        ''
      FROM generate_series(1, 4000) g;

      INSERT INTO agent_transcript_messages
        (thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role, job_id, agent_id, provider, raw_event, raw_line)
      VALUES
        ('thread-plan-target', 'f', 90001, 'x', '2026-12-15T12:00:00Z', 'tool_call', NULL, 'job-noise-1', 'agent-noise-1', 'test',
         '{"type":"tool_call","toolName":"exec","toolCallId":"plan-t1","args":{"command":"echo target-thread"},"result":{"success":true}}'::jsonb, ''),
        ('thread-plan-job-direct', 'f', 90002, 'x', '2026-12-15T12:01:00Z', 'tool_call', NULL, 'job-plan-target', 'agent-noise-1', 'test',
         '{"type":"tool_call","toolName":"exec","toolCallId":"plan-j1","args":{"command":"echo target-job"},"result":{"success":true}}'::jsonb, ''),
        ('thread-plan-agent-direct', 'f', 90003, 'x', '2026-12-15T12:02:00Z', 'tool_call', NULL, 'job-noise-2', 'agent-plan-target', 'test',
         '{"type":"tool_call","toolName":"exec","toolCallId":"plan-a1","args":{"command":"echo target-agent"},"result":{"success":true}}'::jsonb, '');

      ANALYZE agent_transcript_messages;
      ANALYZE agent_job_tasks;
    `);

    const extractCtePlan = (plan: string, cteName: string): string => {
      const lines = plan.split('\n');
      const headerIdx = lines.findIndex(line => new RegExp(`^\\s*CTE ${ cteName }\\b`).test(line));
      if (headerIdx < 0) throw new Error(`Expected CTE ${ cteName } in EXPLAIN plan:\n${ plan }`);
      const headerIndent = lines[headerIdx].match(/^\s*/)?.[0].length ?? 0;
      const section = [lines[headerIdx]];
      for (let i = headerIdx + 1; i < lines.length; i += 1) {
        const indent = lines[i].match(/^\s*/)?.[0].length ?? 0;
        if (indent <= headerIndent) break;
        section.push(lines[i]);
      }
      return section.join('\n');
    };

    const assertScanCtesIndexed = (plan: string, expectedIndexes: readonly string[]): void => {
      for (const cteName of ['tc_scan', 'cli_scan', 'llm_scan'] as const) {
        const section = extractCtePlan(plan, cteName);
        for (const indexName of expectedIndexes) {
          expect(section, `${ cteName } should use ${ indexName }:\n${ section }`).toContain(indexName);
        }
        expect(section, `${ cteName } must not Seq Scan agent_transcript_messages:\n${ section }`)
          .not.toMatch(/Seq Scan on agent_transcript_messages\b/);
      }
    };

    const explainTranscriptScan = async(scope: ToolCallSearchScope): Promise<{ plan: string; callIds: string[] }> => {
      const captured: CapturedStatement[] = [];
      const repo = createRepository(captured);
      const page = await repo.searchTranscriptCalls(scope, { chunkRows: 50 });
      const stmt = captured.find(entry => entry.sql.includes('tc_scan'));
      if (!stmt) throw new Error('Expected searchTranscriptCalls SQL to be captured');
      const rows = await db.query<Record<'QUERY PLAN', string>>(`EXPLAIN (COSTS OFF) ${ stmt.sql }`, stmt.params);
      return {
        plan:    rows.map(row => row['QUERY PLAN']).join('\n'),
        callIds: page.rows.map(row => row.callId ?? ''),
      };
    };

    const threadResult = await explainTranscriptScan({ terms: [], threadIds: ['thread-plan-target'] });
    expect(threadResult.callIds).toEqual(['plan-t1']);
    assertScanCtesIndexed(threadResult.plan, ['idx_agent_transcript_thread_type_time']);

    const jobResult = await explainTranscriptScan({ terms: [], jobId: 'job-plan-target' });
    expect(jobResult.callIds).toEqual(['plan-j1']);
    assertScanCtesIndexed(jobResult.plan, ['idx_agent_transcript_job_type_time', 'idx_agent_transcript_thread_type_time']);

    const agentResult = await explainTranscriptScan({ terms: [], agent: 'agent-plan-target' });
    expect(agentResult.callIds).toEqual(['plan-a1']);
    assertScanCtesIndexed(agentResult.plan, [
      'idx_agent_transcript_agent_type_time',
      'idx_agent_job_tasks_agent_job',
      'idx_agent_transcript_thread_type_time',
    ]);

    // Also verify windowed scoped scan keeps index-aligned plan
    const windowedJobResult = await explainTranscriptScan({
      terms:  [],
      jobId:  'job-plan-target',
      since:  new Date('2026-12-01T00:00:00Z'),
      before: new Date('2026-12-16T00:00:00Z'),
    });
    expect(windowedJobResult.callIds).toEqual(['plan-j1']);
    assertScanCtesIndexed(windowedJobResult.plan, ['idx_agent_transcript_job_type_time', 'idx_agent_transcript_thread_type_time']);
  });
});

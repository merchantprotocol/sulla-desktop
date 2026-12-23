// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Epic A ("Conversation search finds tool calls"), acceptance stories S11 and S12
// plus #4084 review-fix regression coverage (MF1, MF2, SF1-SF5, N4):
// - S11: tool filter + shell `sulla <tool>` across run_command/Bash/command_execution/exec/shell_command,
//   multi-segment MCP prefixes (SF1), explicit /usr/local/bin/sulla paths (SF2),
//   shell control prefixes if|while|until|!|{ (N4), JSONB scalar/array/stringified/double-encoded/malformed/null/primitive/empty-array
//   extractShellCommandFromJsonb() (MF1), negative false-positive rejection, failedOnly, and regex metacharacters.
// - S12: index-aligned scoped transcript scans (threadIds, jobId, agent, combined),
//   wallet seal (S7) and exclusions (S13) under scoped scans, scopedTwoLegScan() materialized Leg 1 floor bound +
//   scopedAgentScan() task-driven legacy probes across dense/sparse/no-match agents + contiguous keyset pagination (MF2),
//   jobId Leg 2 disjointness (SF3),
//   index-backed legacy-agent task-thread membership + exclusions (SF4), exhausted cursors (key === null), short-term and indexed message queries,
//   migration 0201 up/down/idempotency/repair + INCLUDE (thread_id) (SF5),
//   and real-Postgres EXPLAIN query-plan proof including Leg 2 floor Index Cond pushdown.

import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { migrationsRegistry } from '@pkg/agent/database/migrations';
import { up as createAgentTranscriptTables } from '@pkg/agent/database/migrations/0183_agent_transcript_messages';
import { AgentTranscriptScopedSearchIndexes } from '@pkg/agent/database/migrations/0201_agent_transcript_scoped_search_indexes';
import { AgentTaskAgentThreadSearchIndex } from '@pkg/agent/database/migrations/0207_agent_task_agent_thread_search_index';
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
        thread_state JSONB,
        tags TEXT[] NOT NULL DEFAULT '{}'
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
        deleted_at TIMESTAMPTZ,
        tags TEXT[] NOT NULL DEFAULT '{}'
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
    await this.exec("ALTER TABLE agent_transcript_messages ADD COLUMN tags TEXT[] NOT NULL DEFAULT '{}'");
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

describe('S11: tool filter with shell sulla <tool>, #4084 MF1/SF1/SF2/N4, negative cases and regex metacharacters', () => {
  // Story: Jonathon can filter by tool name (exact, prefix, or multi-segment MCP prefix, with or without failedOnly and empty query) and find shell invocations across Antigravity run_command, Claude Bash, Codex command_execution (string or array), exec and shell_command, including explicit /usr/local/bin/sulla paths and shell control prefixes, without false positives
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md & ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S11; #4084 SF1, SF2, N4)
  // Catches: run_command/CommandLine, array command_execution, multi-segment MCP prefix, explicit sulla binary path, or shell control keywords (if/while/until/!/{) being missed, grep/rg/echo/partial-prefix false positives leaking in, or failedOnly dropping shell failures
  it('matches command-position sulla <tool> across providers, explicit paths, control prefixes and MCP prefixes while rejecting false positives', async() => {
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

    // SF2: explicit binary path (/usr/local/bin/sulla and env-prefixed absolute path)
    await insertToolCall('t-abs-path', {
      id: 'abs-path', name: 'run_command',
      args: { CommandLine: "/usr/local/bin/sulla github/git_push '{}'" },
      result: { success: true, output: 'ok' }, at: at(10, 7, 10),
    });
    await insertToolCall('t-abs-path-env', {
      id: 'abs-path-env', name: 'exec',
      args: { command: "CI=1 /opt/sulla/bin/sulla github/git_push '{}'" },
      result: { success: false, error: 'rejected' }, at: at(10, 7, 20),
    });

    // N4: shell control prefixes (if, while, until, !, {)
    await insertToolCall('t-ctrl-if', {
      id: 'ctrl-if', name: 'run_command',
      args: { CommandLine: "if sulla github/git_push '{}'; then echo ok; fi" },
      result: { success: true }, at: at(10, 7, 30),
    });
    await insertToolCall('t-ctrl-while', {
      id: 'ctrl-while', name: 'exec',
      args: { command: "while sulla github/git_push '{}'; do break; done" },
      result: { success: true }, at: at(10, 7, 35),
    });
    await insertToolCall('t-ctrl-until', {
      id: 'ctrl-until', name: 'exec',
      args: { command: "until sulla github/git_push '{}'; do sleep 1; done" },
      result: { success: true }, at: at(10, 7, 40),
    });
    await insertToolCall('t-ctrl-bang', {
      id: 'ctrl-bang', name: 'run_command',
      args: { CommandLine: "! sulla github/git_push '{}'" },
      result: { success: false, error: 'negated' }, at: at(10, 7, 45),
    });
    await insertToolCall('t-ctrl-brace', {
      id: 'ctrl-brace', name: 'run_command',
      args: { CommandLine: "{ sulla github/git_push '{}'; }" },
      result: { success: true }, at: at(10, 7, 50),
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

    // SF1: multi-segment MCP prefix ('acct-1/' matching 'sulla acct-1/mcp/create_issue' and deeper segments)
    await insertToolCall('t-mcp-ok', {
      id: 'mcp-ok', name: 'run_command',
      args: { CommandLine: "sulla acct-1/mcp/create_issue '{\"title\":\"bug\"}'" },
      result: { success: true }, at: at(10, 9, 10),
    });
    await insertToolCall('t-mcp-fail', {
      id: 'mcp-fail', name: 'exec',
      args: { command: "/usr/local/bin/sulla acct-1/mcp/create_issue '{\"title\":\"fail\"}'" },
      result: { success: false, error: 'rate limited' }, at: at(10, 9, 20),
    });
    await insertToolCall('t-mcp-other-acct', {
      id: 'mcp-other-acct', name: 'run_command',
      args: { CommandLine: "sulla acct-10/mcp/create_issue '{}'" },
      result: { success: true }, at: at(10, 9, 30),
    });
    await insertToolCall('t-mcp-fp-echo', {
      id: 'mcp-fp-echo', name: 'exec',
      args: { command: 'echo "sulla acct-1/mcp/create_issue"' },
      result: { success: true }, at: at(10, 9, 40),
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
    await insertToolCall('t-fp-echo-path', {
      id: 'fp-echo-path', name: 'exec',
      args: { command: 'echo /usr/local/bin/sulla github/git_push' },
      result: { success: true }, at: at(10, 13, 30),
    });
    await insertToolCall('t-fp-rel-path', {
      id: 'fp-rel-path', name: 'exec',
      args: { command: "foo/sulla github/git_push '{}'" },
      result: { success: true }, at: at(10, 13, 45),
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

    const expectedExact = [
      'abs-path', 'abs-path-env', 'agy-fail', 'agy-ok', 'cmd-field', 'codex-arr', 'codex-str',
      'ctrl-bang', 'ctrl-brace', 'ctrl-if', 'ctrl-until', 'ctrl-while', 'exec-env', 'toolu_push',
    ];
    const exact = await runSearch({ tool: 'github/git_push', limit: 50 });
    expect(exact.calls.map(c => c.callId).sort()).toEqual(expectedExact);

    const exactFailed = await runSearch({ tool: 'github/git_push', failedOnly: true, limit: 50 });
    expect(exactFailed.calls.map(c => c.callId).sort()).toEqual([
      'abs-path-env', 'agy-fail', 'codex-arr', 'ctrl-bang', 'toolu_push',
    ]);
    expect(exactFailed.calls.every(c => c.outcome === 'failed')).toBe(true);

    const prefix = await runSearch({ tool: 'github/', limit: 50 });
    expect(prefix.calls.map(c => c.callId).sort()).toEqual([
      ...expectedExact, 'partial-extra', 'prefix-pr',
    ].sort());

    const mcpPrefix = await runSearch({ tool: 'acct-1/', limit: 50 });
    expect(mcpPrefix.calls.map(c => c.callId).sort()).toEqual(['mcp-fail', 'mcp-ok']);

    const mcpPrefixFailed = await runSearch({ tool: 'acct-1/', failedOnly: true, limit: 50 });
    expect(mcpPrefixFailed.calls.map(c => c.callId)).toEqual(['mcp-fail']);
    expect(mcpPrefixFailed.calls[0].outcome).toBe('failed');
  });

  // Story: Tool filtering extracts shell commands safely across every JSONB arg shape (scalar, array, stringified JSON, double-encoded string, malformed JSON, null, primitives, empty arrays) with zero SQL cast errors
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md & ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S11; #4084 MF1)
  // Catches: Postgres SQLSTATE 22P02 / invalid JSONB cast or operator errors when transcript or chat shell tool args are non-object JSONB values or malformed strings
  it('extracts shell commands across scalar, array, stringified-JSON, double-encoded, malformed, null, primitive and empty-array JSONB args with zero SQL errors', async() => {
    // Positive shapes that MUST extract and match `github/git_push`
    await insertToolCall('t-mf1-str', {
      id: 'mf1-plain-str', name: 'exec',
      args: "sulla github/git_push '{}'",
      result: { success: true }, at: at(11, 1),
    });
    await insertToolCall('t-mf1-arr', {
      id: 'mf1-top-arr', name: 'exec',
      args: ['/bin/bash', '-lc', "sulla github/git_push '{}'"],
      result: { success: false, error: 'boom' }, at: at(11, 2),
    });
    await insertToolCall('t-mf1-str-obj', {
      id: 'mf1-str-obj', name: 'run_command',
      args: JSON.stringify({ CommandLine: "sulla github/git_push '{}'" }),
      result: { success: true }, at: at(11, 3),
    });
    await insertToolCall('t-mf1-str-obj-arr', {
      id: 'mf1-str-obj-arr', name: 'exec',
      args: JSON.stringify({ command: ['/bin/sh', '-c', "sulla github/git_push '{}'"] }),
      result: { success: true }, at: at(11, 4),
    });
    await insertToolCall('t-mf1-str-arr', {
      id: 'mf1-str-arr', name: 'exec',
      args: JSON.stringify(['/bin/bash', '-lc', "sulla github/git_push '{}'"]),
      result: { success: true }, at: at(11, 5),
    });
    await insertToolCall('t-mf1-dbl', {
      id: 'mf1-double-encoded', name: 'exec',
      args: JSON.stringify("sulla github/git_push '{}'"),
      result: { success: true }, at: at(11, 6),
    });

    // Chat-store tool row with OpenAI-style stringified JSON function.arguments
    await db.query(
      `INSERT INTO conversation_history (id, thread_id, type, title, last_active_at)
       VALUES ('conv-mf1-chat', 'thread-mf1-chat', 'chat', 'Chat stringified args', $1)`,
      [at(11, 7)],
    );
    await db.query(
      `INSERT INTO conversation_messages (id, conversation_id, role, content, tool_calls, tool_call_id, tool_name, tool_result, created_at)
       VALUES ('cm-mf1-1', 'conv-mf1-chat', 'tool', 'pushed', $1::jsonb, 'mf1-chat-str-obj', 'run_command', '{"success":true}'::jsonb, $2)`,
      [
        JSON.stringify([{ id: 'mf1-chat-str-obj', function: { arguments: JSON.stringify({ CommandLine: "sulla github/git_push '{}'" }) } }]),
        at(11, 7),
      ],
    );

    // Non-matching / hostile JSONB shapes that MUST NOT raise SQL errors or falsely match
    await insertToolCall('t-mf1-malformed', {
      id: 'mf1-malformed', name: 'run_command',
      args: '{"CommandLine": "unclosed echo sulla github/git_push',
      result: { success: true }, at: at(11, 8),
    });
    await insertToolCall('t-mf1-null', {
      id: 'mf1-null', name: 'exec',
      args: null,
      result: { success: true }, at: at(11, 9),
    });
    await insertTranscript({
      thread: 't-mf1-missing',
      type:   'tool_call',
      at:     at(11, 10),
      event:  { type: 'tool_call', toolName: 'exec', toolCallId: 'mf1-missing-args', result: { success: true } },
    });
    await insertToolCall('t-mf1-num', {
      id: 'mf1-num', name: 'exec',
      args: 42,
      result: { success: true }, at: at(11, 11),
    });
    await insertToolCall('t-mf1-bool', {
      id: 'mf1-bool', name: 'exec',
      args: true,
      result: { success: true }, at: at(11, 12),
    });
    await insertToolCall('t-mf1-empty-arr', {
      id: 'mf1-empty-arr', name: 'exec',
      args: [],
      result: { success: true }, at: at(11, 13),
    });
    await insertToolCall('t-mf1-obj-empty-arr', {
      id: 'mf1-obj-empty-arr', name: 'exec',
      args: { command: [] },
      result: { success: true }, at: at(11, 14),
    });
    await insertToolCall('t-mf1-str-obj-fp', {
      id: 'mf1-str-obj-fp', name: 'run_command',
      args: JSON.stringify({ CommandLine: 'echo "sulla github/git_push"' }),
      result: { success: true }, at: at(11, 15),
    });

    const outcome = await createService().searchInput({ tool: 'github/git_push', limit: 50 });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.notes).toEqual([]);
    expect(outcome.result.calls.map(c => c.callId).sort()).toEqual([
      'mf1-chat-str-obj',
      'mf1-double-encoded',
      'mf1-plain-str',
      'mf1-str-arr',
      'mf1-str-obj',
      'mf1-str-obj-arr',
      'mf1-top-arr',
    ]);
  });

  // Story: Passing regex metacharacters in the tool filter never triggers Postgres SQLSTATE 2201B and matches literally
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md & ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S11)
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

describe('S12: scoped scans, #4084 MF2/SF3/SF4, wallet seal, exclusions, exhausted cursors and message queries', () => {
  // Story: Scoped jobId, agent, conversationId and combined filters return only in-scope calls and messages while preserving S7 wallet seal and S13 exclusions
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md & ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S12 + S7 + S13)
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

    // Matches both job_id='job-alpha' AND task thread 'thread-alpha-0' -> must be emitted once via Leg 2 disjointness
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

  // Story: Scoped two-leg scans bound Leg 2 by Leg 1's materialized floor, fall back to -infinity for sparse agents (< limit), keep jobId Leg 2 disjoint without DISTINCT ON, and paginate contiguously with zero overlap or dropped rows
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md & ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S12; #4084 MF2, SF3)
  // Catches: floor bound dropping older legacy rows on later pages or sparse agents, Leg 2 duplicating stamped rows after DISTINCT ON removal, or keyset pagination overlapping/skipping rows
  it('paginates scoped agent and job scans contiguously for dense/sparse agents with zero overlap or duplication', async() => {
    const repo = createRepository();

    // --- 1. Dense agent (MF2): interleaved stamped + legacy rows across multiple keyset pages. ---
    await db.query(`INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id, label) VALUES
      ('job-pag-1', 0, 't-pag-task-a', 'agent-pag', 'Pag task A'),
      ('job-pag-2', 0, 't-pag-task-b', 'agent-pag', 'Pag task B')`);

    const expectedAgentOrder = [
      { id: 'ag-10', thread: 't-pag-task-a', at: at(10, 10), agent: 'agent-pag' },  // stamped ON task thread (must not duplicate!)
      { id: 'ag-09', thread: 't-pag-task-a', at: at(10, 9),  agent: null },          // legacy above page 1 floor
      { id: 'ag-08', thread: 't-pag-direct', at: at(10, 8),  agent: 'agent-pag' },  // stamped
      { id: 'ag-07', thread: 't-pag-direct', at: at(10, 7),  agent: 'agent-pag' },  // stamped (page 1 Leg 1 floor when chunkRows=3)
      { id: 'ag-06', thread: 't-pag-task-b', at: at(10, 6),  agent: null },          // legacy below page 1 floor -> must surface on page 2
      { id: 'ag-05', thread: 't-pag-direct', at: at(10, 5),  agent: 'agent-pag' },  // stamped
      { id: 'ag-04', thread: 't-pag-task-b', at: at(10, 4),  agent: null },          // legacy
      { id: 'ag-03', thread: 't-pag-direct', at: at(10, 3),  agent: 'agent-pag' },  // stamped
      { id: 'ag-02', thread: 't-pag-task-a', at: at(10, 2),  agent: null },          // legacy oldest
      { id: 'ag-01', thread: 't-pag-direct', at: at(10, 1),  agent: 'agent-pag' },  // stamped oldest
    ];
    for (const row of expectedAgentOrder) {
      await insertToolCall(row.thread, { id: row.id, args: { command: `echo ${ row.id }` }, result: { success: true }, at: row.at, agent: row.agent });
    }

    const collectAllPages = async(scope: ToolCallSearchScope, chunkRows: number) => {
      const seenCallIds: string[] = [];
      const seenRowIds = new Set<string>();
      let cursor: ToolCallScanCursor | undefined;
      let pages = 0;
      for (;;) {
        const page = await repo.searchTranscriptCalls(scope, { cursor, chunkRows });
        pages += 1;
        for (const r of page.rows) {
          expect(seenRowIds.has(r.rowId), `duplicate rowId ${ r.rowId } (${ r.callId }) across pages`).toBe(false);
          seenRowIds.add(r.rowId);
          seenCallIds.push(r.callId ?? '');
        }
        if (page.exhausted || pages > 20) break;
        cursor = page.next;
      }
      return { seenCallIds, pages };
    };

    const agentWalk = await collectAllPages({ terms: [], agent: 'agent-pag' }, 3);
    expect(agentWalk.pages).toBeGreaterThanOrEqual(3);
    expect(agentWalk.seenCallIds).toEqual(expectedAgentOrder.map(r => r.id));

    // --- 2. Sparse agent (MF2): unrelated newer/older events must not lengthen its legacy lookup. ---
    await db.query(`INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id, label)
      VALUES ('job-sparse', 0, 't-sparse-task', 'agent-sparse', 'Sparse task')`);
    await db.exec(`
      INSERT INTO agent_transcript_messages
        (thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role, job_id, agent_id, provider, raw_event, raw_line)
      SELECT
        't-sparse-noise-' || g, 'sparse-noise-' || g, g, 'sparse-noise-' || g,
        CASE WHEN g <= 500 THEN '2026-12-12T00:00:00Z'::timestamptz + (g || ' seconds')::interval
             ELSE '2026-12-10T00:00:00Z'::timestamptz + (g || ' seconds')::interval END,
        'tool_call', NULL, NULL, 'agent-other', 'test',
        jsonb_build_object('type', 'tool_call', 'toolName', 'exec', 'toolCallId', 'sparse-noise-' || g,
          'args', jsonb_build_object('command', 'echo unrelated'), 'result', jsonb_build_object('success', true)), ''
      FROM generate_series(1, 1000) g;
    `);
    await insertToolCall('t-sparse-direct', { id: 'sp-3', args: { command: 'echo sp-3' }, result: { success: true }, at: at(11, 10), agent: 'agent-sparse' });
    await insertToolCall('t-sparse-task', { id: 'sp-2', args: { command: 'echo sp-2' }, result: { success: true }, at: at(11, 5), agent: null });
    await insertToolCall('t-sparse-task', { id: 'sp-1', args: { command: 'echo sp-1' }, result: { success: true }, at: at(11, 2), agent: null });

    const sparsePage = await repo.searchTranscriptCalls({ terms: [], agent: 'agent-sparse' }, { chunkRows: 5 });
    expect(sparsePage.rows.map(r => r.callId)).toEqual(['sp-3', 'sp-2', 'sp-1']);
    expect(sparsePage.exhausted).toBe(true);
    const sparseUnwindowed = await new ToolCallSearchService(createRepository()).searchInput(
      { agent: 'agent-sparse', tool: 'exec', limit: 5 },
      { includeMessages: false },
    );
    expect(sparseUnwindowed.ok).toBe(true);
    if (sparseUnwindowed.ok) {
      expect(sparseUnwindowed.result.notes).toEqual([]);
      expect(sparseUnwindowed.result.callTotalIsMinimum).toBe(false);
      expect(sparseUnwindowed.result.calls.map(row => row.callId)).toEqual(['sp-3', 'sp-2', 'sp-1']);
    }

    // --- 3. No-match agent: its own task thread is probed; unrelated global rows do not become scan work. ---
    await db.query(`INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id, label)
      VALUES ('job-no-match', 0, 't-no-match-empty', 'agent-no-match', 'No matching transcript')`);
    const noMatchPage = await repo.searchTranscriptCalls({ terms: [], agent: 'agent-no-match' }, { chunkRows: 5 });
    expect(noMatchPage.rows).toEqual([]);
    expect(noMatchPage.exhausted).toBe(true);

    // --- 4. jobId Leg 2 disjointness (job_id IS NULL OR job_id <> $job) + floor bound + pagination (SF3) ---
    await db.query(`INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id, label)
      VALUES ('job-disjoint', 0, 't-jd-0', 'agent-jd', 'Disjoint task')`);
    const expectedJobOrder = [
      { id: 'jd-6', at: at(12, 6), job: 'job-disjoint' }, // stamped ON task thread (Leg 1 only)
      { id: 'jd-5', at: at(12, 5), job: null },           // legacy above page 1 floor (Leg 2)
      { id: 'jd-4', at: at(12, 4), job: 'job-disjoint' }, // stamped ON task thread (Leg 1 floor for chunkRows=2)
      { id: 'jd-3', at: at(12, 3), job: 'job-other' },    // shared task thread with different job_id (Leg 2 disjoint)
      { id: 'jd-2', at: at(12, 2), job: 'job-disjoint' }, // stamped ON task thread (Leg 1)
      { id: 'jd-1', at: at(12, 1), job: null },           // legacy below page 1 floor (Leg 2 on later page)
    ];
    for (const row of expectedJobOrder) {
      await insertToolCall('t-jd-0', { id: row.id, args: { command: `echo ${ row.id }` }, result: { success: true }, at: row.at, job: row.job });
    }

    const jobWalk = await collectAllPages({ terms: [], jobId: 'job-disjoint' }, 2);
    expect(jobWalk.pages).toBeGreaterThanOrEqual(3);
    expect(jobWalk.seenCallIds).toEqual(expectedJobOrder.map(r => r.id));
  });

  // Story: Agent-scoped legacy rows are found beyond the former 200-thread cap while excluding task threads/jobs before membership is evaluated
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md & ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S12; #4084 SF4)
  // Catches: legacy thread caps hiding older task threads or excluded task mappings leaking their transcript rows
  it('finds legacy agent rows beyond the old 200-thread cap and applies thread/job exclusions (SF4)', async() => {
    const excludedJobs: string[] = [];
    const excludedThreads: string[] = [];
    for (let i = 1; i <= 201; i += 1) {
      const padded = String(i).padStart(4, '0');
      excludedJobs.push(`job-sf4-9${ padded }`);
      excludedThreads.push(`t-sf4-excl-${ padded }`);
    }

    await db.query(
      `INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id, label)
       SELECT j, 0, t, 'agent-sf4', 'Excluded newer task'
       FROM unnest($1::text[], $2::text[]) AS u(j, t)`,
      [excludedJobs, excludedThreads],
    );
    await db.query(
      `INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id, label)
       VALUES ('job-sf4-0001', 0, 't-sf4-keep', 'agent-sf4', 'Surviving older task')`,
    );

    await insertToolCall('t-sf4-excl-0001', {
      id: 'sf4-excl-call', args: { command: 'echo excluded' }, result: { success: true }, at: at(10, 12), agent: null,
    });
    await insertToolCall('t-sf4-keep', {
      id: 'sf4-keep-call', args: { command: 'echo surviving' }, result: { success: true }, at: at(10, 6), agent: null,
    });

    const repo = createRepository();
    const byExcludedThreads = await repo.searchTranscriptCalls(
      { terms: [], agent: 'agent-sf4', excludeThreadIds: excludedThreads },
      { chunkRows: 50 },
    );
    expect(byExcludedThreads.rows.map(r => r.callId)).toEqual(['sf4-keep-call']);

    const byExcludedJobs = await repo.searchTranscriptCalls(
      { terms: [], agent: 'agent-sf4', excludeJobIds: excludedJobs },
      { chunkRows: 50 },
    );
    expect(byExcludedJobs.rows.map(r => r.callId)).toEqual(['sf4-keep-call']);
  });

  // Story: Exhausted transcript scan cursors (key === null) and short-term vs indexed message searches execute with zero bind-parameter errors
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md & ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S12)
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

describe('S12: search-index migration lifecycle and real-Postgres EXPLAIN query plans', () => {
  // Story: Migration 0201 is registered non-transactionally with unique ledger name, includes thread_id on idx_agent_job_tasks_agent_job (SF5), applies and rolls back cleanly without touching data, repairs invalid remnants and releases its advisory lock on error
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md & ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S12; #4084 SF5)
  // Catches: migration 0201 wrapped in a transaction, duplicate migration names, missing INCLUDE (thread_id) covering column, broken CONCURRENTLY DDL, non-idempotent up/down, or leaked advisory locks
  it('registers migration 0201 uniquely and non-transactionally, includes thread_id on idx_agent_job_tasks_agent_job, and applies, reverses, repairs and unlocks cleanly', async() => {
    const migrationNames = migrationsRegistry.map(m => m.name);
    expect(new Set(migrationNames).size).toBe(migrationNames.length);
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
      const rows = await db.query<{ name: string; valid: boolean; def: string }>(`
        SELECT c.relname AS name,
               (i.indisvalid AND i.indisready AND i.indislive) AS valid,
               pg_get_indexdef(i.indexrelid) AS def
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND c.relname = ANY($1::text[])
        ORDER BY c.relname
      `, [expectedIndexes]);
      return rows;
    };

    // Idempotent up + SF5 INCLUDE (thread_id) covering index verification
    await db.withClient(client => AgentTranscriptScopedSearchIndexes.up(client));
    await db.withClient(client => AgentTranscriptScopedSearchIndexes.up(client));
    const afterUp = await listValidIndexes();
    expect(afterUp.map(({ name, valid }) => ({ name, valid }))).toEqual(expectedIndexes.slice().sort().map(name => ({ name, valid: true })));
    const taskIdxDef = afterUp.find(r => r.name === 'idx_agent_job_tasks_agent_job')?.def ?? '';
    expect(taskIdxDef).toMatch(/INCLUDE\s*\(\s*thread_id\s*\)/i);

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
    expect(invalidRow).toMatchObject({ name: 'idx_agent_transcript_job_type_time', valid: false });

    await db.withClient(client => AgentTranscriptScopedSearchIndexes.up(client));
    const afterRepair = await listValidIndexes();
    expect(afterRepair.map(({ name, valid }) => ({ name, valid }))).toEqual(expectedIndexes.slice().sort().map(name => ({ name, valid: true })));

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

  // Story: 0207 covers the distinct task-thread ordering used to find legacy/null-agent rows without sorting every task for a high-volume agent.
  // Catches: the new migration being transactional/unregistered, a missing ordered key, or a broken/non-idempotent concurrent rollback.
  it('registers and idempotently applies and reverses the agent/thread/job search index (S12 legacy-agent path)', async() => {
    const migrationNames = migrationsRegistry.map(m => m.name);
    expect(new Set(migrationNames).size).toBe(migrationNames.length);
    const entry = migrationsRegistry.find(m => m.name === '0207_agent_task_agent_thread_search_index');
    expect(entry).toBeDefined();
    expect('transactional' in entry! && entry.transactional).toBe(false);

    const listIndex = () => db.query<{ name: string; valid: boolean; def: string }>(`
      SELECT c.relname AS name,
             (i.indisvalid AND i.indisready AND i.indislive) AS valid,
             pg_get_indexdef(i.indexrelid) AS def
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname = 'idx_agent_job_tasks_agent_thread_job'
        -- Specs run in per-worker schemas; only this schema's table counts.
        AND i.indrelid = 'agent_job_tasks'::regclass
    `);

    await db.withClient(client => AgentTaskAgentThreadSearchIndex.up(client));
    await db.withClient(client => AgentTaskAgentThreadSearchIndex.up(client));
    const [index] = await listIndex();
    expect(index).toMatchObject({ name: 'idx_agent_job_tasks_agent_thread_job', valid: true });
    expect(index.def).toMatch(/\(agent_id, thread_id, job_id DESC\)/i);
    // pg_get_indexdef wraps the partial predicate in an extra pair of parentheses.
    expect(index.def).toMatch(/WHERE \(*agent_id IS NOT NULL\) AND \(thread_id IS NOT NULL\)+/i);

    await db.withClient(client => AgentTaskAgentThreadSearchIndex.down(client));
    await db.withClient(client => AgentTaskAgentThreadSearchIndex.down(client));
    expect(await listIndex()).toEqual([]);
  });

  // Story: Scoped jobId, threadIds and agent transcript scans use index-aligned scans (0192 + 0201) with Leg 2 floor Index Cond pushdown rather than full-table sequential scans
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md & ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S12; #4084 MF2, SF3, SF5)
  // Catches: scoped transcript scan SQL drifting off the partial B-tree indexes, losing Leg 2 floor Index Cond pushdown, or falling back to unindexed Seq Scan on agent_transcript_messages
  it('plans scoped threadIds, jobId and agent transcript scans using index-aligned scans with floor Index Cond pushdown and zero Seq Scan on agent_transcript_messages', async() => {
    // Seed 4,000 transcript rows and 20,000 task mappings, so the agent's 500 task threads are selective enough for Postgres to use the task-thread index.
    await db.exec(`
      INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id, label)
      SELECT 'job-noise-' || (g % 250), g / 250, 'thread-noise-' || (g % 1000), 'agent-noise-' || (g % 1000), 'Noise task ' || repeat('n', 80) || g
      FROM generate_series(1, 20000) g;

      INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id, label) VALUES
        ('job-plan-target', 0, 'thread-plan-job-task', 'agent-other', 'Target job task'),
        ('task-plan-agent-0000', 0, 'thread-plan-agent-legacy', 'agent-plan-target', 'Target agent legacy task');

      INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id, label)
      SELECT 'task-plan-agent-' || lpad(g::text, 4, '0'), 0, 'thread-plan-agent-noise-' || g, 'agent-plan-target', 'Target-agent task ' || g
      FROM generate_series(1, 500) g;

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
         '{"type":"tool_call","toolName":"exec","toolCallId":"plan-a1","args":{"command":"echo target-agent"},"result":{"success":true}}'::jsonb, ''),
        ('thread-plan-agent-legacy', 'f', 90004, 'x', '2026-12-15T12:03:00Z', 'tool_call', NULL, NULL, NULL, 'test',
         '{"type":"tool_call","toolName":"exec","toolCallId":"plan-al1","args":{"command":"echo legacy-agent"},"result":{"success":true}}'::jsonb, '');

      ANALYZE agent_transcript_messages;
      ANALYZE agent_job_tasks;
    `);
    await db.withClient(client => AgentTaskAgentThreadSearchIndex.up(client));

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

    const assertScanCtesIndexed = (
      plan: string,
      expectedIndexes: readonly string[],
      options: { expectFloorIndexCond?: boolean } = {},
    ): void => {
      for (const cteName of ['tc_scan', 'cli_scan', 'llm_scan'] as const) {
        const section = extractCtePlan(plan, cteName);
        for (const indexName of expectedIndexes) {
          expect(section, `${ cteName } should use ${ indexName }:\n${ section }`).toContain(indexName);
        }
        expect(section, `${ cteName } must not Seq Scan agent_transcript_messages:\n${ section }`)
          .not.toMatch(/Seq Scan on agent_transcript_messages\b/);
        if (options.expectFloorIndexCond) {
          expect(section, `${ cteName } Leg 2 should push floor bound into Index Cond:\n${ section }`)
            .toMatch(/Index Cond:[^\n]*floor(?:_\d+)?\.min_at[^\n]*floor(?:_\d+)?\.min_id/);
        }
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
    assertScanCtesIndexed(
      jobResult.plan,
      ['idx_agent_transcript_job_type_time', 'idx_agent_transcript_thread_type_time'],
      { expectFloorIndexCond: true },
    );

    const agentResult = await explainTranscriptScan({ terms: [], agent: 'agent-plan-target' });
    expect(agentResult.callIds).toEqual(['plan-al1', 'plan-a1']);
    assertScanCtesIndexed(
      agentResult.plan,
      ['idx_agent_transcript_agent_type_time', 'idx_agent_transcript_thread_type_time', 'idx_agent_job_tasks_agent_thread_job'],
      { expectFloorIndexCond: true },
    );

    const unwindowedAgentSearch = await new ToolCallSearchService(createRepository()).searchInput(
      { agent: 'agent-plan-target', tool: 'exec', limit: 3 },
      { includeMessages: false },
    );
    expect(unwindowedAgentSearch.ok).toBe(true);
    if (unwindowedAgentSearch.ok) {
      expect(unwindowedAgentSearch.result.notes).toEqual([]);
      expect(unwindowedAgentSearch.result.callTotalIsMinimum).toBe(false);
      expect(unwindowedAgentSearch.result.calls.map(row => row.callId)).toEqual(['plan-al1', 'plan-a1']);
    }

    // Also verify windowed scoped scan keeps index-aligned plan + floor Index Cond pushdown
    const windowedJobResult = await explainTranscriptScan({
      terms:  [],
      jobId:  'job-plan-target',
      since:  new Date('2026-12-01T00:00:00Z'),
      before: new Date('2026-12-16T00:00:00Z'),
    });
    expect(windowedJobResult.callIds).toEqual(['plan-j1']);
    assertScanCtesIndexed(
      windowedJobResult.plan,
      ['idx_agent_transcript_job_type_time', 'idx_agent_transcript_thread_type_time'],
      { expectFloorIndexCond: true },
    );
  });
});

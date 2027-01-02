// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

// Epic: "Conversation search finds tool calls" (acceptance S1-S13, brief
// CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md in the Sulla Desktop project folder).
// Runs the real ToolCallSearchService + ToolCallSearchRepository SQL against an
// in-memory PGlite with the real transcript tables and synthetic rows.

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { up as createAgentTranscriptTables } from '@pkg/agent/database/migrations/0183_agent_transcript_messages';
import { ToolCallSearchRepository } from '@pkg/agent/database/models/ToolCallSearchRepository';
import { ToolCallSearchFormatter } from '@pkg/agent/services/ToolCallSearchFormatter';
import { ToolCallSearchService, type ToolCallSearchOutcome, type ToolCallSearchResult } from '@pkg/agent/services/ToolCallSearchService';

const WALLET_URL = 'http://127.0.0.1:4777/api/wallet/send';
const DAY = '2026-12-';

let pg: PGlite;
let insideTimeoutWrapper = false;
const timeoutsUsed: number[] = [];
let queryHook: ((sql: string) => void) | null = null;

/** The Postgres client surface the repository uses: every query must run inside withStatementTimeout. */
const strictDatabase = {
  query: async<T>(sql: string, params: unknown[] = []): Promise<T[]> => {
    if (!insideTimeoutWrapper) throw new Error('query ran outside the statement-timeout wrapper');
    queryHook?.(sql);
    return (await pg.query(sql, params)).rows as T[];
  },
  withStatementTimeout: async<T>(ms: number, callback: () => Promise<T>): Promise<T> => {
    timeoutsUsed.push(ms);
    const previous = insideTimeoutWrapper;
    insideTimeoutWrapper = true;
    try { return await callback() } finally { insideTimeoutWrapper = previous }
  },
};

function service(database: any = strictDatabase): ToolCallSearchService {
  return new ToolCallSearchService(new ToolCallSearchRepository(database));
}

async function run(input: Record<string, unknown>, svc = service()): Promise<ToolCallSearchResult> {
  const outcome = await svc.searchInput(input);
  if (!outcome.ok) throw new Error(`search failed: ${ outcome.message }`);
  return outcome.result;
}

let tick = 0;
const at = (day: number, hour = 12) => `${ DAY }${ String(day).padStart(2, '0') }T${ String(hour).padStart(2, '0') }:00:00Z`;

async function transcript(row: { thread: string; type: string; event: unknown; at?: string; job?: string | null; agent?: string | null; role?: string }): Promise<void> {
  tick += 1;
  await pg.query(
    `INSERT INTO agent_transcript_messages (thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role, job_id, agent_id, provider, raw_event, raw_line)
     VALUES ($1, 'f', $2, 'x', $3, $4, $5, $6, $7, $8, $9::jsonb, '')`,
    [row.thread, tick, row.at ?? at(10), row.type, row.role ?? null, row.job ?? null, row.agent ?? null, 'test', JSON.stringify(row.event)],
  );
}

const toolCall = (thread: string, o: { name?: string; id: string; args: unknown; result?: unknown; at?: string; job?: string; agent?: string }) =>
  transcript({ thread, type: 'tool_call', at: o.at, job: o.job, agent: o.agent, event: { type: 'tool_call', toolName: o.name ?? 'exec', toolCallId: o.id, args: o.args, ...(o.result === undefined ? {} : { result: o.result }) } });

const claudeUse = (thread: string, o: { id: string; name?: string; input: unknown; at?: string; job?: string; agent?: string }) =>
  transcript({ thread, type: 'cli_event', at: o.at, job: o.job, agent: o.agent, event: { type: 'cli_event', provider: 'claude', direction: 'event', event: { type: 'assistant', message: { content: [{ type: 'tool_use', id: o.id, name: o.name ?? 'Bash', input: o.input }] } } } });

const claudeResult = (thread: string, id: string, content: string, isError: boolean, at?: string) =>
  transcript({ thread, type: 'cli_event', at, event: { type: 'cli_event', provider: 'claude', direction: 'event', event: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } } } });

const codexItem = (thread: string, kind: 'item.started' | 'item.completed', item: Record<string, unknown>, at?: string) =>
  transcript({ thread, type: 'cli_event', at, event: { type: 'cli_event', provider: 'codex', direction: 'event', event: { type: kind, item } } });

async function chatConversation(o: { id: string; thread: string; title?: string | null; agent?: string }): Promise<void> {
  await pg.query('INSERT INTO conversation_history (id, thread_id, type, title, agent_id) VALUES ($1, $2, $3, $4, $5)', [o.id, o.thread, 'chat', o.title ?? null, o.agent ?? null]);
}

async function chatMessage(o: { id: string; conv: string; role: string; content?: string | null; toolName?: string; toolCallId?: string; toolCalls?: unknown; toolResult?: unknown; at?: string }): Promise<void> {
  await pg.query(
    `INSERT INTO conversation_messages (id, conversation_id, role, content, tool_name, tool_call_id, tool_calls, tool_result, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)`,
    [o.id, o.conv, o.role, o.content ?? null, o.toolName ?? null, o.toolCallId ?? null,
      o.toolCalls === undefined ? null : JSON.stringify(o.toolCalls), o.toolResult === undefined ? null : JSON.stringify(o.toolResult), o.at ?? at(10)],
  );
}

beforeAll(async() => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TABLE conversation_history (id text PRIMARY KEY, thread_id text, type text NOT NULL DEFAULT 'chat', title text, agent_id text, last_active_at timestamptz DEFAULT now(), deleted_at timestamptz, thread_state jsonb, tags text[] NOT NULL DEFAULT '{}');
    CREATE TABLE conversation_messages (
      id text PRIMARY KEY, conversation_id text NOT NULL, seq bigint GENERATED ALWAYS AS IDENTITY, role text NOT NULL, content text,
      tool_calls jsonb, tool_call_id text, tool_name text, tool_result jsonb, created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz, tags text[] NOT NULL DEFAULT '{}'
    );
    CREATE TABLE agent_jobs (job_id text PRIMARY KEY, parent_thread_id text);
    CREATE TABLE agent_job_tasks (job_id text NOT NULL, task_index integer NOT NULL, thread_id text, agent_id text, label text, PRIMARY KEY (job_id, task_index));
  `);
  await pg.exec(createAgentTranscriptTables);
  await pg.exec("ALTER TABLE agent_transcript_messages ADD COLUMN tags text[] NOT NULL DEFAULT '{}'");
});

afterAll(async() => { await pg.close() });

beforeEach(async() => {
  await pg.exec('TRUNCATE agent_transcript_messages, agent_transcript_cursors, conversation_history, conversation_messages, agent_jobs, agent_job_tasks');
  timeoutsUsed.length = 0;
  queryHook = null;
});

describe('finding and showing tool calls (S1, S2, S3, S9)', () => {
  // Story: Jonathon can search for text from a shell command an agent ran and see exactly what was sent and returned
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md, acceptance S1-S3
  // Catches: search returning "No conversations found" for tool calls, JSON-escaped arguments, or a missing worker/job label
  it('finds a worker job\'s shell call by its arguments and shows args, result, outcome, time and job', async() => {
    await pg.query(`INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id, label) VALUES ('job-7', 0, 'agent-job-7-0', 'codex-sol-worker', 'Fix the login bug')`);
    await toolCall('agent-job-7-0', {
      id: 'c1', args: { command: 'python3 -c "print(\'hi\')"' }, result: { success: true, output: 'hi\n' },
      at: at(9, 15), job: 'job-7', agent: 'codex-sol-worker',
    });

    const result = await run({ query: 'python3 -c' });

    expect(result.calls).toHaveLength(1);
    const hit = result.calls[0];
    expect(hit.toolName).toBe('exec');
    expect(hit.args).toContain('python3 -c "print(\'hi\')"');
    expect(hit.args).not.toContain('\\"');
    expect(hit.outcome).toBe('worked');
    expect(hit.result).toContain('hi');
    expect(hit.at).toBe('2026-12-09T15:00:00.000Z');
    expect(hit.thread).toMatchObject({ threadId: 'agent-job-7-0', jobId: 'job-7', jobLabel: 'Fix the login bug', agentId: 'codex-sol-worker' });

    const text = new ToolCallSearchFormatter('action:"read"').format(result);
    expect(text).toContain('exec');
    expect(text).toContain('python3 -c "print(\'hi\')"');
    expect(text).toContain('job-7');
    expect(text).toContain('Fix the login bug');
  });

  // Story: Jonathon sees a long tool result trimmed with a clear marker instead of a wall of text
  // Asked: 2026-12-15 · Source: acceptance S2
  // Catches: a silently cut or unbounded result
  it('marks a long result as truncated', async() => {
    await toolCall('thread-long', { id: 'l1', args: { command: 'cat big-file' }, result: { success: true, output: 'x'.repeat(5000) } });
    const result = await run({ query: 'cat big-file' });
    expect(result.calls[0].result).toContain('[truncated');
    expect(result.calls[0].result.length).toBeLessThan(2500);
  });

  // Story: Calls made by Claude-run, Codex-run and native agents are all found and shown the same way
  // Asked: 2026-12-15 · Source: acceptance S9
  // Catches: one provider's stored shape (cli_event tool_use / Codex item) not being searched
  it('finds a Claude call, a Codex call and a native call and renders each with tool, args and result', async() => {
    await claudeUse('agent-job-c-0', { id: 'toolu_a', input: { command: 'echo provider-marker-claude' }, at: at(10, 1) });
    await claudeResult('agent-job-c-0', 'toolu_a', 'claude-output', false, at(10, 2));
    await codexItem('agent-job-x-0', 'item.completed', { id: 'item_1', type: 'command_execution', command: 'echo provider-marker-codex', aggregated_output: 'codex-output', exit_code: 0, status: 'completed' }, at(10, 3));
    await toolCall('thread-native', { id: 'n1', args: { command: 'echo provider-marker-native' }, result: { success: true, output: 'native-output' }, at: at(10, 4) });

    const result = await run({ query: 'provider-marker' });
    const byThread = new Map(result.calls.map(call => [call.thread.threadId, call]));

    expect(result.calls).toHaveLength(3);
    expect(byThread.get('agent-job-c-0')).toMatchObject({ toolName: 'Bash', outcome: 'worked' });
    expect(byThread.get('agent-job-c-0')?.result).toContain('claude-output');
    expect(byThread.get('agent-job-x-0')).toMatchObject({ toolName: 'command_execution', outcome: 'worked' });
    expect(byThread.get('agent-job-x-0')?.result).toContain('codex-output');
    expect(byThread.get('thread-native')?.result).toContain('native-output');
    for (const call of result.calls) expect(call.args).toContain('echo provider-marker');
  });

  // Story: A call that a chat agent made appears too, with a real title and message count
  // Asked: 2026-12-15 · Source: acceptance S3, S4
  // Catches: chat-store tool rows (conversation_messages) not being searched, or "0 msgs" on a conversation with messages
  it('finds a chat-store tool call and counts the conversation\'s messages', async() => {
    await chatConversation({ id: 'conv-chat', thread: 'thread-chat', title: 'Release plan', agent: 'sulla' });
    await chatMessage({ id: 'm1', conv: 'conv-chat', role: 'user', content: 'push it', at: at(10, 1) });
    await chatMessage({
      id: 'm2', conv: 'conv-chat', role: 'tool', toolName: 'github/git_push', toolCallId: 'cc1',
      toolCalls: [{ id: 'cc1', arguments: { branch: 'chat-marker-branch' } }], toolResult: { success: true, output: 'pushed' }, at: at(10, 2),
    });

    const result = await run({ query: 'chat-marker-branch' });

    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]).toMatchObject({ toolName: 'github/git_push', outcome: 'worked', source: 'chat' });
    expect(result.calls[0].thread.title).toBe('Release plan');
    expect(result.calls[0].thread.messageCount).toBeGreaterThan(0);
  });
});

describe('titles and counts (S4)', () => {
  // Story: A worker thread that has tool calls but no message events still shows a real label and never "0 msgs"
  // Asked: 2026-12-15 · Source: acceptance S4, plan review
  // Catches: a blank title or "0 msgs" on worker hits
  it('labels a worker thread with no messages from its job label and omits a zero message count', async() => {
    await pg.query(`INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id, label) VALUES ('job-9', 0, 'agent-job-9-0', 'sonnet-worker', 'Audit the billing page')`);
    await toolCall('agent-job-9-0', { id: 'w1', args: { command: 'grep label-marker' }, result: { success: true }, job: 'job-9' });

    const result = await run({ query: 'label-marker' });

    expect(result.calls[0].thread.title).toBe('Audit the billing page');
    const text = new ToolCallSearchFormatter('action:"read"').format(result);
    expect(text).not.toMatch(/\b0 msgs\b/);
    expect(text).toContain('Audit the billing page');
  });

  // Story: A conversation whose title is blank still shows its first user message as the title
  // Asked: 2026-12-15 · Source: acceptance S4 ("real title (or the first user message)")
  // Catches: "(untitled thread ...)" shown for a conversation that has a user message
  it('uses the first user message when the chat conversation has no title', async() => {
    await chatConversation({ id: 'conv-notitle', thread: 'thread-notitle', title: null });
    await chatMessage({ id: 'n1', conv: 'conv-notitle', role: 'user', content: 'Please review the invoice export', at: at(10, 1) });
    await chatMessage({
      id: 'n2', conv: 'conv-notitle', role: 'tool', toolName: 'exec', toolCallId: 'k1',
      toolCalls: [{ id: 'k1', arguments: { command: 'notitle-marker' } }], toolResult: { success: true }, at: at(10, 2),
    });

    const result = await run({ query: 'notitle-marker' });

    expect(result.calls[0].thread.title).toContain('Please review the invoice export');
    expect(result.calls[0].thread.messageCount).toBe(2);
  });
});

describe('no result recorded (S5)', () => {
  // Story: A call that never got a result (running or worker died) is shown as "no result recorded", never an error
  // Asked: 2026-12-15 · Source: acceptance S5, plan review
  // Catches: a Claude tool_use without tool_result, or a Codex item.started without item.completed, shown as worked or throwing
  it('shows an unanswered Claude tool_use and an unfinished Codex item as no result recorded', async() => {
    await claudeUse('agent-job-d-0', { id: 'toolu_dead', input: { command: 'sleep-marker claude' } });
    await codexItem('agent-job-d-1', 'item.started', { id: 'item_dead', type: 'command_execution', command: 'sleep-marker codex' });

    const result = await run({ query: 'sleep-marker' });

    expect(result.calls.map(call => call.outcome)).toEqual(['no result recorded', 'no result recorded']);
    const text = new ToolCallSearchFormatter('action:"read"').format(result);
    expect(text).toContain('no result recorded');
  });

  // Story: A Codex call that finished is shown once with its result, not also as an unfinished started item
  // Asked: 2026-12-15 · Source: acceptance S5, S9
  // Catches: the same Codex call listed twice, once as "no result recorded"
  it('shows a completed Codex call once', async() => {
    await codexItem('agent-job-d-2', 'item.started', { id: 'item_ok', type: 'command_execution', command: 'once-marker' }, at(10, 1));
    await codexItem('agent-job-d-2', 'item.completed', { id: 'item_ok', type: 'command_execution', command: 'once-marker', aggregated_output: 'done', exit_code: 0, status: 'completed' }, at(10, 2));

    const result = await run({ query: 'once-marker' });

    expect(result.calls).toHaveLength(1);
    expect(result.calls[0].outcome).toBe('worked');
  });

  // Story: A Claude call the agent logged as a tool_call row AND as a cli_event is listed once
  // Asked: 2026-12-15 · Source: plan review case (2)
  // Catches: duplicate hits for one call
  it('lists a call recorded both as tool_call and cli_event once', async() => {
    await claudeUse('agent-job-dup-0', { id: 'toolu_dup', input: { command: 'dup-marker' }, at: at(10, 1) });
    await toolCall('agent-job-dup-0', { id: 'cli-agent-job-dup-0-toolu_dup', name: 'Bash', args: { command: 'dup-marker' }, result: { success: true, output: 'ok' }, at: at(10, 2) });

    const result = await run({ query: 'dup-marker' });

    expect(result.calls).toHaveLength(1);
    expect(result.calls[0].source).toBe('tool_call');
  });
});

describe('wallet seal (S7)', () => {
  // Story: A wallet call never shows up in any search, however it was stored
  // Asked: 2026-12-15 · Source: acceptance S7, plan review case (1)
  // Catches: wallet-origin chat rows, wallet call ids saved on the cursor, or wallet-origin arguments leaking into results
  it('never returns wallet-origin chat rows, cursor-listed wallet call ids or wallet-origin transcript calls', async() => {
    await chatConversation({ id: 'conv-w', thread: 'thread-w', title: 'Wallet chat' });
    await chatMessage({
      id: 'w1', conv: 'conv-w', role: 'tool', toolName: 'exec', toolCallId: 'wc1',
      toolCalls: [{ id: 'wc1', arguments: { command: `curl ${ WALLET_URL } seal-marker` } }], toolResult: { success: true, output: 'seal-marker sent' },
    });
    await chatMessage({ id: 'w2', conv: 'conv-w', role: 'assistant', content: `seal-marker via ${ WALLET_URL }` });
    await pg.query(`INSERT INTO agent_transcript_cursors (thread_id, log_file, file_identity, wallet_call_ids) VALUES ('thread-c', 'l', 'f', ARRAY['saved-wallet-id'])`);
    await toolCall('thread-c', { id: 'saved-wallet-id', args: { command: 'seal-marker plain looking' }, result: { success: true, output: 'seal-marker' } });
    await toolCall('thread-c', { id: 'cli-thread-c-scoped-wallet-id', args: { command: 'seal-marker scoped' }, result: { success: true } });
    await pg.query(`UPDATE agent_transcript_cursors SET wallet_call_ids = ARRAY['saved-wallet-id','scoped-wallet-id'] WHERE thread_id = 'thread-c'`);
    await toolCall('thread-t', { id: 't1', args: { url: WALLET_URL, note: 'seal-marker' }, result: { success: true } });
    await toolCall('thread-ok', { id: 'ok1', args: { command: 'seal-marker visible' }, result: { success: true, output: 'fine' } });

    const result = await run({ query: 'seal-marker' });

    expect(result.calls.map(call => call.thread.threadId)).toEqual(['thread-ok']);
    expect(result.conversations).toHaveLength(0);
  });
});

describe('exclusion (S13)', () => {
  // Story: A reviewing agent can exclude its own conversation and every worker it launched (and their workers) from search
  // Asked: 2026-12-15 · Source: acceptance S13, plan review case (4)
  // Catches: the reviewer's own calls or its workers' (or workers-of-workers') calls coming back in its search
  it('excludes the conversation, its workers and workers of workers but keeps unrelated threads', async() => {
    await chatConversation({ id: 'conv-A', thread: 'thread-A', title: 'Reviewer' });
    await pg.query(`INSERT INTO agent_jobs (job_id, parent_thread_id) VALUES ('job-1', 'thread-A'), ('job-2', 'agent-job-1-0'), ('job-other', 'thread-B')`);
    await pg.query(`INSERT INTO agent_job_tasks (job_id, task_index, thread_id) VALUES ('job-1', 0, 'agent-job-1-0'), ('job-2', 0, 'agent-job-2-0'), ('job-other', 0, 'agent-job-o-0')`);
    for (const thread of ['thread-A', 'agent-job-1-0', 'agent-job-2-0', 'thread-B', 'agent-job-o-0']) {
      await toolCall(thread, { id: `x-${ thread }`, args: { command: 'exclude-marker' }, result: { success: true } });
    }
    await toolCall('thread-job-id-only', { id: 'ji', args: { command: 'exclude-marker' }, result: { success: true }, job: 'job-2' });

    const all = await run({ query: 'exclude-marker' });
    expect(all.calls).toHaveLength(6);

    const result = await run({ query: 'exclude-marker', excludeConversationIds: ['conv-A'] });

    expect(result.calls.map(call => call.thread.threadId).sort()).toEqual(['agent-job-o-0', 'thread-B']);
  });

  // Story: Excluding a conversation also hides its chat-store calls
  // Asked: 2026-12-15 · Source: acceptance S13
  // Catches: chat rows of the excluded conversation still returned
  it('excludes the conversation\'s own chat-store tool calls', async() => {
    await chatConversation({ id: 'conv-X', thread: 'thread-X', title: 'Mine' });
    await chatConversation({ id: 'conv-Y', thread: 'thread-Y', title: 'Theirs' });
    for (const conv of ['conv-X', 'conv-Y']) {
      await chatMessage({ id: `m-${ conv }`, conv, role: 'tool', toolName: 'exec', toolCallId: `t-${ conv }`, toolCalls: [{ id: `t-${ conv }`, arguments: { command: 'chatexclude-marker' } }], toolResult: { success: true } });
    }

    const result = await run({ query: 'chatexclude-marker', excludeConversationIds: ['conv-X'] });

    expect(result.calls.map(call => call.thread.conversationId)).toEqual(['conv-Y']);
  });
});

describe('filters (S6, S11, S12)', () => {
  // Story: Searching by tool name returns only that tool's calls, and with failed-only only its failures; an empty query works with a filter
  // Asked: 2026-12-15 · Source: acceptance S11
  // Catches: other tools or successful calls mixed in, or an empty query being refused when a filter is given
  it('filters by tool and failed only, with an empty query', async() => {
    await toolCall('t1', { name: 'github/git_push', id: 'a', args: { branch: 'one' }, result: { success: true }, at: at(10, 1) });
    await toolCall('t1', { name: 'github/git_push', id: 'b', args: { branch: 'two' }, result: { success: false, error: 'rejected' }, at: at(10, 2) });
    await toolCall('t1', { name: 'github/create_pr', id: 'c', args: { branch: 'three' }, result: { success: false, error: 'nope' }, at: at(10, 3) });

    const pushes = await run({ tool: 'github/git_push' });
    expect(pushes.calls.map(call => call.toolName)).toEqual(['github/git_push', 'github/git_push']);

    const failedPushes = await run({ tool: 'github/git_push', failedOnly: true });
    expect(failedPushes.calls).toHaveLength(1);
    expect(failedPushes.calls[0]).toMatchObject({ outcome: 'failed' });
    expect(failedPushes.calls[0].args).toContain('two');

    const failedAny = await run({ failedOnly: true });
    expect(failedAny.calls.map(call => call.outcome)).toEqual(['failed', 'failed']);
  });

  // Story: "Failed only" also catches a Claude-run call whose tool_result block says is_error
  // Asked: 2026-12-15 · Source: acceptance S11 + S9 (Claude-run calls shown the same way)
  // Catches: failed-only silently dropping Claude calls because their failure lives in a separate result event
  it('finds a failed Claude call with failed only', async() => {
    await claudeUse('agent-job-f-0', { id: 'toolu_bad', input: { command: 'failclaude-marker' }, at: at(10, 1) });
    await claudeResult('agent-job-f-0', 'toolu_bad', 'command not found', true, at(10, 2));
    await claudeUse('agent-job-f-0', { id: 'toolu_good', input: { command: 'failclaude-marker ok' }, at: at(10, 3) });
    await claudeResult('agent-job-f-0', 'toolu_good', 'fine', false, at(10, 4));

    const result = await run({ query: 'failclaude-marker', failedOnly: true });

    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]).toMatchObject({ outcome: 'failed' });
    expect(result.calls[0].result).toContain('command not found');
  });

  // risk: data accuracy — failedOnly must ignore both JSON null and its legacy stringified form, but retain real errors and explicit MCP failure flags.
  it('does not classify Codex MCP null-error results as failed', async() => {
    const tool = 'sulla-native/browse_tools';
    const thread = 'thread-mcp-error-classifier';
    await toolCall(thread, { id: 'mcp-error-null', name: tool, args: { query: 'synthetic null' }, result: { error: null, result: { content: [] } } });
    await toolCall(thread, { id: 'mcp-error-absent', name: tool, args: { query: 'synthetic absent' }, result: { result: { content: [] } } });
    await toolCall(thread, { id: 'mcp-error-legacy-null', name: tool, args: { query: 'synthetic legacy' }, result: { error: 'null', result: { content: [] } } });
    await toolCall(thread, { id: 'mcp-error-real', name: tool, args: { query: 'synthetic real' }, result: { error: 'permission denied', result: { content: [] } } });
    await toolCall(thread, { id: 'mcp-result-is-error', name: tool, args: { query: 'synthetic MCP flag' }, result: { isError: true, content: [{ type: 'text', text: 'tool denied' }] } });
    await toolCall(thread, { id: 'mcp-success-false', name: tool, args: { query: 'synthetic success flag' }, result: { success: false } });

    const failed = await run({ tool, failedOnly: true });

    expect(failed.calls.map(call => call.callId).sort()).toEqual(['mcp-error-real', 'mcp-result-is-error', 'mcp-success-false']);
    expect(failed.calls.every(call => call.outcome === 'failed')).toBe(true);
  });

  // Story: A time window and an agent / job filter narrow results, and combine with the query
  // Asked: 2026-12-15 · Source: acceptance S12
  // Catches: calls outside the window, from other agents or other jobs being returned
  it('applies since/before, agent and job filters together with the query', async() => {
    await pg.query(`INSERT INTO agent_job_tasks (job_id, task_index, thread_id, agent_id) VALUES ('job-a', 0, 'agent-job-a-0', 'codex-sol-worker')`);
    await toolCall('agent-job-a-0', { id: 'f1', args: { command: 'window-marker old' }, at: at(2), job: 'job-a', agent: 'codex-sol-worker' });
    await toolCall('agent-job-a-0', { id: 'f2', args: { command: 'window-marker mid' }, at: at(10), job: 'job-a', agent: 'codex-sol-worker' });
    await toolCall('agent-job-a-0', { id: 'f3', args: { command: 'window-marker late' }, at: at(20), job: 'job-a', agent: 'codex-sol-worker' });
    await toolCall('agent-job-b-0', { id: 'f4', args: { command: 'window-marker other' }, at: at(10), job: 'job-b', agent: 'sonnet-worker' });
    await toolCall('agent-job-b-0', { id: 'f5', args: { command: 'unrelated text' }, at: at(10), job: 'job-b', agent: 'sonnet-worker' });

    const windowed = await run({ query: 'window-marker', since: at(5), before: at(15) });
    expect(windowed.calls).toHaveLength(2);
    expect(windowed.calls.every(call => !call.args.includes('old') && !call.args.includes('late'))).toBe(true);

    const byAgent = await run({ query: 'window-marker', agent: 'codex-sol-worker', since: at(5), before: at(15) });
    expect(byAgent.calls).toHaveLength(1);
    expect(byAgent.calls[0].args).toContain('mid');

    const byJob = await run({ query: 'window-marker', jobId: 'job-b' });
    expect(byJob.calls).toHaveLength(1);
    expect(byJob.calls[0].args).toContain('other');

    const byConversation = await run({ query: 'window-marker', conversationId: 'agent-job-b-0' });
    expect(byConversation.calls).toHaveLength(1);
  });

  // Story: A search matching many calls returns the newest first, honors `limit` up to 50 and says how many more exist
  // Asked: 2026-12-15 · Source: acceptance S6
  // Catches: oldest-first ordering, a limit that is ignored or capped under 20, or a silent cut-off with no "more" count
  it('returns newest first, honors a limit of 30 and reports the rest', async() => {
    await pg.query(
      `INSERT INTO agent_transcript_messages (thread_id, file_identity, source_offset, line_sha256, event_at, event_type, raw_event, raw_line)
       SELECT 'bulk', 'f', 1000 + g, 'x', '2026-12-01T00:00:00Z'::timestamptz + (g || ' minutes')::interval, 'tool_call',
              jsonb_build_object('type', 'tool_call', 'toolName', 'exec', 'toolCallId', 'bulk-' || g, 'args', jsonb_build_object('command', 'bulk-marker ' || g), 'result', jsonb_build_object('success', true)), ''
       FROM generate_series(1, 60) g`,
    );

    const result = await run({ query: 'bulk-marker', limit: 30 });

    expect(result.calls).toHaveLength(30);
    expect(result.calls[0].args).toContain('bulk-marker 60');
    expect(result.calls[29].args).toContain('bulk-marker 31');
    expect(result.callTotal).toBe(60);
    const text = new ToolCallSearchFormatter('action:"read"').format(result);
    expect(text).toMatch(/30 more not shown/);

    const capped = await run({ query: 'bulk-marker', limit: 500 });
    expect(capped.calls.length).toBe(50);
  });
});

describe('break-it queries and failure handling (S8)', () => {
  // Story: Odd queries return a normal result or a clear message and never throw or break the recall lane
  // Asked: 2026-12-15 · Source: acceptance S8 (break-it charter)
  // Catches: a thrown error or SQL error for quotes, backslashes, % _ ', SQL-looking text, emoji, very long or empty input
  it('answers every break-it query without throwing and still finds quotes and backslashes in stored arguments', async() => {
    await toolCall('thread-q', { id: 'q1', args: { command: 'say "hello" C:\\temp\\x 100% a_b it\'s 😀' }, result: { success: true } });
    const queries = ['', ' ', 'a', 'x'.repeat(700), '"hello"', 'C:\\temp', '100%', 'a_b', "it's", "'; DROP TABLE agent_transcript_messages; --", '😀', '%', '_', '\\', '"'];

    for (const query of queries) {
      const outcome: ToolCallSearchOutcome = await service().searchInput({ query });
      expect(typeof (outcome.ok ? 'ok' : outcome.message)).toBe('string');
      if (!outcome.ok) expect(outcome.message.length).toBeGreaterThan(0);
    }

    for (const query of ['"hello"', 'C:\\temp', '100%', 'a_b', "it's", '😀']) {
      expect((await run({ query })).calls).toHaveLength(1);
    }
    expect((await run({ query: 'zzz-no-such-text' })).calls).toHaveLength(0);
    const survived = await pg.query('SELECT count(*)::int AS n FROM agent_transcript_messages');
    expect((survived.rows[0] as { n: number }).n).toBe(1);
  });

  // Story: Every search query runs under the statement-time-limit wrapper, and a timeout becomes a clear message, not a thrown error
  // Asked: 2026-12-15 · Source: acceptance S8, plan review case (8)
  // Catches: a query outside withStatementTimeout (can block the awaited recall lane) or a timeout that throws
  it('runs every statement inside the timeout wrapper and reports a timeout as a note', async() => {
    await pg.query(`INSERT INTO agent_job_tasks (job_id, task_index, thread_id) VALUES ('job-t', 0, 'agent-job-t-0')`);
    await toolCall('agent-job-t-0', { id: 't1', args: { command: 'timeout-marker' }, result: { success: true }, job: 'job-t' });
    await run({ query: 'timeout-marker', excludeConversationIds: ['thread-none'], conversationId: 'job-t' });
    expect(timeoutsUsed.length).toBeGreaterThanOrEqual(4);
    expect(Math.min(...timeoutsUsed)).toBeGreaterThan(0);

    const timingOut = {
      ...strictDatabase,
      query: async() => { throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }) },
    };
    const outcome = await service(timingOut).searchInput({ query: 'timeout-marker' });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.result.calls).toHaveLength(0);
      expect(outcome.result.notes.join(' ')).toMatch(/time limit/i);
    }
    const scoped = await service(timingOut).searchInput({ query: 'x', conversationId: 'c1' });
    expect(scoped.ok).toBe(false);
    if (!scoped.ok) expect(scoped.message).toMatch(/time limit/i);
  });
});

describe('counts stay honest when twin rows are removed (NMF1, NMF2)', () => {
  // Story: "N found" matches what is listed when one call is stored twice (tool_call row plus Claude cli_event), in normal and failed-only mode
  // Asked: 2026-12-15 · Source: acceptance S6, delta review NMF1
  // Catches: a duplicate twin inflating the total, or failed-only counting calls that were filtered out
  it('counts a twin pair once, in normal and failed-only mode', async() => {
    await claudeUse('agent-job-n-0', { id: 'toolu_f', input: { command: 'twincount-marker fail' }, at: at(10, 1) });
    await claudeResult('agent-job-n-0', 'toolu_f', 'denied', true, at(10, 1));
    await toolCall('agent-job-n-0', { id: 'cli-agent-job-n-0-toolu_f', name: 'Bash', args: { command: 'twincount-marker fail' }, result: { success: false, error: 'denied' }, at: at(10, 2) });
    await toolCall('thread-n-ok', { id: 'ok', args: { command: 'twincount-marker fine' }, result: { success: true, output: 'ok' }, at: at(10, 3) });

    const all = await run({ query: 'twincount-marker' });
    expect(all.calls).toHaveLength(2);
    expect(all.callTotal).toBe(2);

    const failed = await run({ query: 'twincount-marker', failedOnly: true });
    expect(failed.calls).toHaveLength(1);
    expect(failed.calls[0].outcome).toBe('failed');
    expect(failed.callTotal).toBe(1);
  });

  // Story: A chat-store tool call that the transcript also recorded is listed once and counted once
  // Asked: 2026-12-15 · Source: acceptance S6, delta review NMF2
  // Catches: the same call shown from both the chat store and the transcript
  it('lists a chat-store call and its transcript twin once', async() => {
    await chatConversation({ id: 'conv-tw', thread: 'thread-tw', title: 'Twin chat' });
    await chatMessage({ id: 'tw1', conv: 'conv-tw', role: 'user', content: 'go', at: at(10, 1) });
    await chatMessage({
      id: 'tw2', conv: 'conv-tw', role: 'tool', toolName: 'exec', toolCallId: 'twin-1',
      toolCalls: [{ id: 'twin-1', arguments: { command: 'chattwin-marker' } }], toolResult: { success: true, output: 'ok' }, at: at(10, 2),
    });
    await toolCall('thread-tw', { id: 'twin-1', args: { command: 'chattwin-marker' }, result: { success: true, output: 'ok' }, at: at(10, 2) });

    const result = await run({ query: 'chattwin-marker' });

    expect(result.calls).toHaveLength(1);
    expect(result.callTotal).toBe(1);
  });
});

describe('wallet seal in failed-only and Claude shapes (S7)', () => {
  // Story: A wallet call never appears even when searching for failures or when its text is only in a Claude cli_event
  // Asked: 2026-12-15 · Source: acceptance S7
  // Catches: the failed-only or Claude paths skipping the wallet check
  it('hides failed wallet calls and Claude wallet calls', async() => {
    await toolCall('thread-wf', { id: 'wf1', args: { url: WALLET_URL, note: 'walletfail-marker' }, result: { success: false, error: 'bad' } });
    await claudeUse('agent-job-wc-0', { id: 'toolu_w', input: { command: `curl ${ WALLET_URL } walletfail-marker` } });
    await claudeResult('agent-job-wc-0', 'toolu_w', 'boom', true);
    await toolCall('thread-wok', { id: 'wok', args: { command: 'walletfail-marker visible' }, result: { success: false, error: 'bad' } });

    const failed = await run({ query: 'walletfail-marker', failedOnly: true });
    const normal = await run({ query: 'walletfail-marker' });

    expect(failed.calls.map(call => call.thread.threadId)).toEqual(['thread-wok']);
    expect(normal.calls.map(call => call.thread.threadId)).toEqual(['thread-wok']);
  });
});

describe('a timed-out chunk is retried once, smaller (S6, S8)', () => {
  // Story: A busy database that times out one chunk still returns every match once, with no failure note
  // Asked: 2026-12-15 · Source: acceptance S6/S8, delta commit 7a863d0
  // Catches: no retry (search returns nothing), retry at the same size, retry looping, or the retry duplicating hits
  it('retries the transcript chunk once at a quarter of the size and returns each hit once', async() => {
    await toolCall('thread-r1', { id: 'r1', args: { command: 'retry-marker one' }, result: { success: true }, at: at(10, 1) });
    await toolCall('thread-r2', { id: 'r2', args: { command: 'retry-marker two' }, result: { success: true }, at: at(10, 2) });
    const repository = new ToolCallSearchRepository(strictDatabase as any);
    const sizes: number[] = [];
    const real = repository.searchTranscriptCalls.bind(repository);
    (repository as any).searchTranscriptCalls = async(scope: any, options: any) => {
      sizes.push(options.chunkRows);
      if (sizes.length === 1) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      return real(scope, options);
    };

    const result = await run({ query: 'retry-marker' }, new ToolCallSearchService(repository));

    expect(sizes.length).toBeGreaterThanOrEqual(2);
    expect(sizes[1]).toBe(Math.max(100, Math.floor(sizes[0] / 4)));
    expect(result.calls.map(call => call.thread.threadId).sort()).toEqual(['thread-r1', 'thread-r2']);
    expect(result.callTotal).toBe(2);
    expect(result.notes.join(' ')).not.toMatch(/failed|time limit/i);
  });

  // Story: If the retry also times out the search says so instead of looping or throwing
  // Asked: 2026-12-15 · Source: acceptance S8
  // Catches: endless retries or a thrown error
  it('gives up after the second timeout with a time-limit note', async() => {
    const repository = new ToolCallSearchRepository(strictDatabase as any);
    let attempts = 0;
    (repository as any).searchTranscriptCalls = async() => {
      attempts += 1;
      throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    };

    const result = await run({ query: 'retry-marker' }, new ToolCallSearchService(repository));

    expect(attempts).toBe(2);
    expect(result.notes.join(' ')).toMatch(/time limit/i);
  });
});

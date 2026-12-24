// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { ToolCallSearchRepository } from '@pkg/agent/database/models/ToolCallSearchRepository';
import { ToolCallSearchService, type ToolCallHit } from '@pkg/agent/services/ToolCallSearchService';

let db: PGlite;

/**
 * A chat tab (conversation chat-C, local thread local-C) whose transcript is
 * recorded in a separate backend thread (thread_state.thread.backendThreadId
 * = backend-B). Its chat-store tool rows have twins in backend-B, so the
 * search hides them and must find the calls through backend-B instead.
 */
const FIXTURE = `
  CREATE TABLE conversation_history (
    id text PRIMARY KEY, thread_id text, type text, agent_id text, title text,
    last_active_at timestamptz, deleted_at timestamptz, thread_state jsonb,
    tags text[] NOT NULL DEFAULT '{}' -- migration 0208
  );
  CREATE TABLE conversation_messages (
    id text PRIMARY KEY, conversation_id text, role text, content text, tool_name text, tool_call_id text,
    tool_result jsonb, tool_calls jsonb, created_at timestamptz, seq bigint, deleted_at timestamptz,
    tags text[] NOT NULL DEFAULT '{}' -- migration 0208
  );
  CREATE TABLE agent_transcript_messages (
    id bigserial PRIMARY KEY, thread_id text, job_id text, agent_id text, provider text, role text,
    event_type text, event_at timestamptz, ingested_at timestamptz DEFAULT now(), raw_event jsonb,
    tags text[] NOT NULL DEFAULT '{}' -- migration 0208
  );
  CREATE TABLE agent_transcript_cursors (thread_id text PRIMARY KEY, wallet_call_ids text[]);
  CREATE TABLE agent_job_tasks (job_id text, thread_id text, agent_id text, label text);
  CREATE TABLE agent_jobs (job_id text, parent_thread_id text);

  INSERT INTO conversation_history VALUES
    ('chat-C', 'local-C', 'chat', 'sulla', 'Deploy chat', '2026-12-16T12:30:00Z', NULL,
     '{"thread":{"id":"local-C","backendThreadId":"backend-B"}}');

  INSERT INTO conversation_messages VALUES
    ('a1', 'chat-C', 'assistant', NULL, NULL, NULL, NULL, '[{"id":"tool_call-1","arguments":{"command":"deploy prod"}}]', '2026-12-16T12:00:00Z', 1, NULL),
    ('m1', 'chat-C', 'tool', 'deployed ok', 'exec', 'tool_call-1', '{"status":"done","output":"deployed ok"}', NULL, '2026-12-16T12:00:00Z', 2, NULL),
    ('m2', 'chat-C', 'tool', 'built', 'exec', 'tool_call-2', '{"status":"done","output":"built"}',
     '[{"id":"tool_call-2","arguments":{"command":"make build"}}]', '2026-12-16T12:05:00Z', 3, NULL),
    ('m3', 'chat-C', 'tool', NULL, 'exec', 'tool_call-9', '{"status":"running"}',
     '[{"id":"tool_call-9","arguments":{"command":"long migrate"}}]', '2026-12-16T12:00:40Z', 4, NULL),
    ('m4', 'chat-C', 'tool', 'ok', 'exec', 'tool_call-3', '{"status":"done","output":"ok"}',
     '[{"id":"tool_call-3","arguments":{"command":"wallet balance"}}]', '2026-12-16T12:20:00Z', 5, NULL);

  INSERT INTO agent_transcript_messages (thread_id, event_type, event_at, raw_event) VALUES
    ('backend-B', 'tool_call', '2026-12-16T12:00:05Z',
     '{"toolName":"exec","toolCallId":"call-1","args":{"command":"deploy prod"},"result":{"output":"deployed ok"}}'),
    ('backend-B', 'tool_call', '2026-12-16T12:10:00Z',
     '{"toolName":"exec","toolCallId":"call-2","args":{"command":"make build"},"result":{"output":"built"}}'),
    ('other-T', 'tool_call', '2026-12-16T12:01:00Z',
     '{"toolName":"exec","toolCallId":"x-1","args":{"command":"deploy staging"},"result":{"output":"."}}');

  INSERT INTO agent_transcript_cursors VALUES ('backend-B', ARRAY['call-3']);
`;

beforeEach(async() => {
  db = new PGlite();
  await db.exec(FIXTURE);
});

afterEach(async() => {
  await db.close();
});

function service(): ToolCallSearchService {
  const database = {
    query:                async <T>(text: string, params?: unknown[]) => (await db.query<T>(text, params as any[])).rows,
    withStatementTimeout: <T>(_ms: number, run: () => Promise<T>) => run(),
  };
  // A frozen clock: PGlite is slower than Postgres, and the time budget is not what these tests check.
  return new ToolCallSearchService(new ToolCallSearchRepository(database as never), undefined, undefined, undefined, undefined, undefined, () => 0);
}

async function search(input: Record<string, unknown>): Promise<ToolCallHit[]> {
  const outcome = await service().searchInput(input, { includeMessages: false });
  if (!outcome.ok) throw new Error(outcome.message);
  return outcome.result.calls;
}

// Story: Searching one chat-tab conversation finds the tool calls it made
// Asked: 2026-12-16 · Source: Opus delta review of PR #4017 (must-fix)
// Catches: resolveConversation leaving out backendThreadId, so the chat rows are hidden as twins and their transcript rows are never scanned
// risk: data accuracy
it('returns a chat tab call exactly once when filtered by its conversationId', async() => {
  const hits = await search({ conversationId: 'chat-C', query: 'deploy' });

  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({ callId: 'call-1', source: 'tool_call', toolName: 'exec', outcome: 'worked' });
  expect(hits[0].thread.threadId).toBe('backend-B');
});

// Story: Searching by the backend thread id finds the same conversation
// Asked: 2026-12-16 · Source: Opus delta review of PR #4017 (reverse lookup)
// risk: data accuracy
it('scopes a search given the backend thread id to the linked chat tab as well', async() => {
  const hits = await search({ conversationId: 'backend-B', tool: 'exec' });

  expect(hits.map(hit => hit.callId).sort()).toEqual(['call-1', 'call-2', 'tool_call-9']);
});

// Story: Each call shows once, including long calls, and a running call is not hidden by a sibling
// Asked: 2026-12-16 · Source: Opus delta review of PR #4017 (twin matching)
// Catches: the +/-2 min id window duplicating calls longer than 2 min; the name-only fallback hiding a running call behind a sibling's row
// risk: data accuracy
it('hides chat twins by call id over a wide window and keeps a running sibling', async() => {
  const hits = await search({ conversationId: 'chat-C', tool: 'exec' });

  // One record per call: call-1 and call-2 through their transcript rows, the running call through its chat row.
  expect(hits.map(hit => hit.callId).sort()).toEqual(['call-1', 'call-2', 'tool_call-9']);
  expect(hits.filter(hit => hit.callId === 'tool_call-2')).toHaveLength(0);
  expect(hits.find(hit => hit.callId === 'tool_call-9')).toMatchObject({ source: 'chat', outcome: 'no result recorded' });
});

// Story: Wallet calls never appear in search results
// Asked: 2026-12-16 · Source: Opus delta review of PR #4017 (walletIdSeal chat path)
// Catches: the chat-row wallet id seal comparing 'tool_<id>' against the chat thread instead of the stripped id in the backend thread
// risk: wallet privacy
it('seals a chat row whose transcript-form call id is a saved wallet call id of the backend thread', async() => {
  const scoped = await search({ conversationId: 'chat-C', query: 'wallet' });
  const everywhere = await search({ query: 'wallet' });

  expect(scoped).toEqual([]);
  expect(everywhere).toEqual([]);
});

// Story: Excluding a conversation also excludes the calls in its backend thread
// Asked: 2026-12-16 · Source: Opus delta review of PR #4017 (resolveDescendants)
// risk: data accuracy
it('excludes a chat tab conversation together with its backend thread', async() => {
  const hits = await search({ query: 'deploy', excludeConversationIds: ['chat-C'] });

  expect(hits.map(hit => hit.callId)).toEqual(['x-1']);
});

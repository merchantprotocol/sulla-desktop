// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Epic A ("Conversation search finds tool calls"), acceptance story S8:
// Legacy title/summary search escaping, break-it queries, query length capping,
// and limit enforcement in ConversationHistoryModel and browser/search_conversations.

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { up as createAgentTranscriptTables } from '@pkg/agent/database/migrations/0183_agent_transcript_messages';
import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { ToolCallSearchRepository } from '@pkg/agent/database/models/ToolCallSearchRepository';
import { ToolCallSearchService } from '@pkg/agent/services/ToolCallSearchService';
import { SearchConversationsWorker } from '@pkg/agent/tools/browser/search_conversations';

const dbState = vi.hoisted(() => ({ db: undefined as PGlite | undefined }));

vi.mock('@pkg/agent/database/PostgresClient', () => ({
  postgresClient: {
    query:                async <T>(sql: string, args?: unknown[]): Promise<T[]> => (await dbState.db!.query<T>(sql, args as any[])).rows,
    queryOne:             async <T>(sql: string, args?: unknown[]): Promise<T | null> => (await dbState.db!.query<T>(sql, args as any[])).rows[0] ?? null,
    queryAll:             async <T>(sql: string, args?: unknown[]): Promise<T[]> => (await dbState.db!.query<T>(sql, args as any[])).rows,
    withStatementTimeout: async <T>(_ms: number, run: () => Promise<T>): Promise<T> => run(),
  },
}));

const emptyHistory = {
  listRecentConversations: async() => ({ threads: [], scanCapped: false }),
  readConversation:        async() => [],
} as any;

async function insertConversation(row: {
  id: string;
  threadId?: string;
  title?: string | null;
  summary?: string | null;
  lastMessagePreview?: string | null;
  archived?: boolean;
  deleted?: boolean;
  hidden?: boolean;
  lastActiveAt?: string;
}): Promise<void> {
  await dbState.db!.query(
    `INSERT INTO conversation_history
       (id, thread_id, type, title, summary, last_message_preview, status, archived, deleted_at, hidden, last_active_at)
     VALUES ($1, $2, 'chat', $3, $4, $5, 'active', $6, $7, $8, $9)`,
    [
      row.id,
      row.threadId ?? `thread-${ row.id }`,
      row.title ?? null,
      row.summary ?? null,
      row.lastMessagePreview ?? null,
      row.archived ?? false,
      row.deleted ? '2026-12-15T00:00:00Z' : null,
      row.hidden ?? false,
      row.lastActiveAt ?? '2026-12-15T12:00:00Z',
    ],
  );
}

function createWorker(): SearchConversationsWorker {
  const database = {
    query:                async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await dbState.db!.query<T>(sql, params as any[])).rows,
    withStatementTimeout: async <T>(_ms: number, run: () => Promise<T>): Promise<T> => run(),
  };
  const service = new ToolCallSearchService(
    new ToolCallSearchRepository(database as never),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => 0,
  );
  return new SearchConversationsWorker(emptyHistory, service);
}

beforeEach(async() => {
  dbState.db = new PGlite();
  await ConversationHistoryModel.ensureTable();
  await dbState.db.exec(`
    ALTER TABLE conversation_history ADD COLUMN IF NOT EXISTS last_message_preview TEXT;
    ALTER TABLE conversation_history ADD COLUMN IF NOT EXISTS thread_state JSONB;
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
  await dbState.db.exec(createAgentTranscriptTables);
});

afterEach(async() => {
  await dbState.db?.close();
  dbState.db = undefined;
});

describe('ConversationHistoryModel LIKE escaping and limit clamping (S8)', () => {
  // Story: Jonathon can search conversation titles and summaries for %, _, \, quotes, SQL-like text, emoji and regex chars without wildcard leaks or SQL errors
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md & ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S8)
  // Catches: unescaped %, _ or \ matching unrelated conversations, or break-it input throwing SQL errors
  it('treats %, _ and \\ literally in search() and handles break-it queries cleanly', async() => {
    await insertConversation({ id: 'c-pct', title: '100% done', summary: 'shipped 50% early' });
    await insertConversation({ id: 'c-nopct', title: '1000 done', summary: 'shipped 500 early' });
    await insertConversation({ id: 'c-under', title: 'foo_bar notes', summary: 'key_value' });
    await insertConversation({ id: 'c-nounder', title: 'fooxbar notes', summary: 'keyxvalue' });
    await insertConversation({ id: 'c-slash', title: 'C:\\temp\\build', summary: 'win\\path' });
    await insertConversation({ id: 'c-noslash', title: 'C:tempbuild', summary: 'winpath' });
    await insertConversation({ id: 'c-special', title: 'say "hello" it\'s 😀', summary: 'emoji summary' });
    await insertConversation({ id: 'c-regex', title: 'pattern a[b(c*+?.^$|\\ end', summary: 'regex chars' });
    await insertConversation({ id: 'c-plain', title: 'ordinary planning thread', summary: 'nothing special' });

    expect((await ConversationHistoryModel.search('%')).map(r => r.id)).toEqual(['c-pct']);
    expect((await ConversationHistoryModel.search('100%')).map(r => r.id)).toEqual(['c-pct']);
    expect((await ConversationHistoryModel.search('_')).map(r => r.id)).toEqual(['c-under']);
    expect((await ConversationHistoryModel.search('foo_bar')).map(r => r.id)).toEqual(['c-under']);
    expect((await ConversationHistoryModel.search('\\')).map(r => r.id).sort()).toEqual(['c-regex', 'c-slash']);
    expect((await ConversationHistoryModel.search('C:\\temp')).map(r => r.id)).toEqual(['c-slash']);
    expect((await ConversationHistoryModel.search('"hello"')).map(r => r.id)).toEqual(['c-special']);
    expect((await ConversationHistoryModel.search("it's")).map(r => r.id)).toEqual(['c-special']);
    expect((await ConversationHistoryModel.search('😀')).map(r => r.id)).toEqual(['c-special']);
    expect((await ConversationHistoryModel.search('a[b(c*+?.^$|\\')).map(r => r.id)).toEqual(['c-regex']);

    for (const query of ['', 'a', 'x'.repeat(700), "'; DROP TABLE conversation_history; --", '[unterminated(']) {
      const rows = await ConversationHistoryModel.search(query);
      expect(Array.isArray(rows)).toBe(true);
    }

    const total = (await dbState.db!.query<{ n: number }>('SELECT count(*)::int AS n FROM conversation_history')).rows[0].n;
    expect(total).toBe(9);
  });

  // Story: Jonathon can search History views (active, archived, deleted) for literal %, _ and \ across title, summary and preview without wildcard matches
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md & ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S8)
  // Catches: searchView() omitting ESCAPE '\\' and matching unrelated active, archived or deleted rows
  it('treats %, _ and \\ literally in searchView() across title, summary and last_message_preview', async() => {
    await insertConversation({ id: 'v-pct', title: 'plain', lastMessagePreview: 'progress 99%' });
    await insertConversation({ id: 'v-under', title: 'plain', summary: 'task_id', archived: true });
    await insertConversation({ id: 'v-slash', title: 'C:\\logs', deleted: true });
    await insertConversation({ id: 'v-plain', title: 'unrelated conversation', summary: 'clean', lastMessagePreview: 'progress 990' });
    await insertConversation({ id: 'v-del-plain', title: 'deleted plain', deleted: true });

    expect((await ConversationHistoryModel.searchView('%', 'active')).map(r => r.id)).toEqual(['v-pct']);
    expect((await ConversationHistoryModel.searchView('_', 'archived')).map(r => r.id)).toEqual(['v-under']);
    expect((await ConversationHistoryModel.searchView('\\', 'deleted')).map(r => r.id)).toEqual(['v-slash']);
  });

  // Story: ConversationHistoryModel.search() honors an explicit limit and clamps it to [1, 100] while preserving default 100
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md & ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S8)
  // Catches: search() ignoring caller limit or rejecting out-of-range/zero limit inputs
  it('honors explicit limit and clamps to [1, 100] with default 100', async() => {
    for (let i = 1; i <= 12; i++) {
      await insertConversation({
        id:           `lim-${ i }`,
        title:        `Budget review #${ i }`,
        lastActiveAt: `2026-12-15T12:${ String(i).padStart(2, '0') }:00Z`,
      });
    }

    expect(await ConversationHistoryModel.search('Budget review', 3)).toHaveLength(3);
    expect(await ConversationHistoryModel.search('Budget review', 0)).toHaveLength(12);
    expect(await ConversationHistoryModel.search('Budget review', -5)).toHaveLength(1);
    expect(await ConversationHistoryModel.search('Budget review', 250)).toHaveLength(12);
    expect(await ConversationHistoryModel.search('Budget review')).toHaveLength(12);
  });
});

describe('browser/search_conversations break-it queries, 500-char cap and limit (S8)', () => {
  // Story: Calling browser/search_conversations with break-it queries never errors, escapes wildcards literally, and caps 500+ char queries cleanly
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md & ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S8)
  // Catches: wildcard queries matching unrelated titles, unnormalized 500+ char queries failing or bypassing parser cap, or break-it input crashing search_conversations
  it('handles all break-it queries cleanly without wildcard leaks and caps 500+ char queries', async() => {
    const longPrefix = 'q'.repeat(500);
    await insertConversation({ id: 'b-pct', title: 'Discount 25% off' });
    await insertConversation({ id: 'b-under', title: 'deploy_script run' });
    await insertConversation({ id: 'b-slash', title: 'D:\\repo\\app' });
    await insertConversation({ id: 'b-special', title: 'quoted "ok" it\'s 😀' });
    await insertConversation({ id: 'b-regex', title: 'regex a[b(c*+?.^$|\\ literal' });
    await insertConversation({ id: 'b-long', title: `${ longPrefix } tail` });
    await insertConversation({ id: 'b-plain', title: 'Unrelated Alpha Thread' });

    const worker = createWorker();

    // Empty / whitespace queries without filters are refused cleanly, never throwing.
    for (const empty of ['', '   ']) {
      const response = await (worker as any)._validatedCall({ action: 'search', query: empty });
      expect(response.successBoolean).toBe(false);
      expect(response.responseString).toMatch(/query/i);
    }

    // Wildcard characters match only literal rows and never leak Unrelated Alpha Thread.
    const pct = await (worker as any)._validatedCall({ action: 'search', query: '%' });
    expect(pct.successBoolean).toBe(true);
    expect(pct.responseString).toContain('Discount 25% off');
    expect(pct.responseString).not.toContain('Unrelated Alpha Thread');

    const under = await (worker as any)._validatedCall({ action: 'search', query: '_' });
    expect(under.successBoolean).toBe(true);
    expect(under.responseString).toContain('deploy_script run');
    expect(under.responseString).not.toContain('Unrelated Alpha Thread');

    const slash = await (worker as any)._validatedCall({ action: 'search', query: '\\' });
    expect(slash.successBoolean).toBe(true);
    expect(slash.responseString).toContain('D:\\repo\\app');
    expect(slash.responseString).not.toContain('Unrelated Alpha Thread');

    // 500+ character query is capped cleanly to 500 chars and matches the 500-char prefix without error.
    const overlong = await (worker as any)._validatedCall({ action: 'search', query: `${ longPrefix }${ 'z'.repeat(200) }` });
    expect(overlong.successBoolean).toBe(true);
    expect(overlong.responseString).toContain('id=b-long');
    expect(overlong.responseString).toMatch(/500 characters/i);

    // Other break-it queries (1 char, quotes, apostrophe, SQL-looking text, emoji, regex chars) never throw.
    for (const query of ['a', '"ok"', "it's", "'; DROP TABLE conversation_history; --", '😀', 'a[b(c*+?.^$|\\', '[unterminated(']) {
      const response = await (worker as any)._validatedCall({ action: 'search', query });
      expect(response.successBoolean).toBe(true);
    }

    const quoted = await (worker as any)._validatedCall({ action: 'search', query: '"ok"' });
    expect(quoted.responseString).toContain('id=b-special');
    const emoji = await (worker as any)._validatedCall({ action: 'search', query: '😀' });
    expect(emoji.responseString).toContain('id=b-special');
    const regexHit = await (worker as any)._validatedCall({ action: 'search', query: 'a[b(c*+?.^$|\\' });
    expect(regexHit.responseString).toContain('id=b-regex');
  });

  // Story: Calling browser/search_conversations honors explicit limit (default 10, max 50) and keeps exclusions out of title hits without under-filling
  // Asked: 2026-12-15 · Source: CONVERSATION-SEARCH-TOOL-CALLS-BRIEF.md & ACCEPTANCE-conversation-search-tool-calls.md (Epic A, S8)
  // Catches: search_conversations returning up to 100 title rows despite limit, or losing slots when excluded conversations are filtered out
  it('enforces limit (default 10, explicit N, max 50) and honors excludeConversationIds on title hits', async() => {
    for (let i = 1; i <= 55; i++) {
      await insertConversation({
        id:           `conv-${ i }`,
        threadId:     `thread-${ i }`,
        title:        `Sprint retro #${ i }`,
        lastActiveAt: `2026-12-15T12:${ String(Math.floor(i / 60)).padStart(2, '0') }:${ String(i % 60).padStart(2, '0') }Z`,
      });
    }

    const worker = createWorker();

    const defaultRes = await (worker as any)._validatedCall({ action: 'search', query: 'Sprint retro' });
    expect(defaultRes.successBoolean).toBe(true);
    expect(defaultRes.responseString).toContain('Found 10 conversation(s).');

    const explicitRes = await (worker as any)._validatedCall({ action: 'search', query: 'Sprint retro', limit: 3 });
    expect(explicitRes.successBoolean).toBe(true);
    expect(explicitRes.responseString).toContain('Found 3 conversation(s).');

    const excludedRes = await (worker as any)._validatedCall({
      action:                 'search',
      query:                  'Sprint retro',
      limit:                  3,
      excludeConversationIds: ['conv-55', 'thread-54'],
    });
    expect(excludedRes.successBoolean).toBe(true);
    expect(excludedRes.responseString).toContain('Found 3 conversation(s).');
    expect(excludedRes.responseString).not.toContain('id=conv-55');
    expect(excludedRes.responseString).not.toContain('id=conv-54');
    expect(excludedRes.responseString).toContain('id=conv-53');

    const cappedRes = await (worker as any)._validatedCall({ action: 'search', query: 'Sprint retro', limit: 999 });
    expect(cappedRes.successBoolean).toBe(true);
    expect(cappedRes.responseString).toContain('Found 50 conversation(s).');
  });
});

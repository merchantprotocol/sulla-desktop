// SPDX-License-Identifier: GPL-2.0-or-later
import { PGlite } from '@electric-sql/pglite';
import { afterEach, expect, it, vi } from 'vitest';
import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';

/** The real model over a real PGlite database; `shuttingDown` mirrors PostgresClient.query resolving [] while shutting down. */
const f = vi.hoisted(() => ({ db: undefined as PGlite | undefined, shuttingDown: false }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: {
  query: async(sql: string, args?: unknown[]) => f.shuttingDown ? [] : (await f.db!.query(sql, args)).rows,
  queryOne: async(sql: string, args?: unknown[]) => f.shuttingDown ? undefined : (await f.db!.query(sql, args)).rows[0],
} }));

afterEach(async() => {
  f.shuttingDown = false;
  await f.db?.close();
  f.db = undefined;
});

const row = { id: 'a2a-dm-thread-1', thread_id: 'thread-1', type: 'chat' as const, title: 'Agent messages · generalist', channel_id: 'generalist', agent_id: 'generalist', status: 'active' as const, hidden: false };

it('stores the DM History row and resolves only after it is written', async() => { // risk: lost inbound DMs — the retry marker is cleared only after this resolves
  f.db = new PGlite();
  await ConversationHistoryModel.ensureTable();

  await ConversationHistoryModel.recordConversationStrict(row);
  await ConversationHistoryModel.recordConversationStrict(row); // upsert stays one row

  expect((await f.db.query<{ id: string; thread_id: string; hidden: boolean }>('SELECT id, thread_id, hidden FROM conversation_history')).rows)
    .toEqual([{ id: 'a2a-dm-thread-1', thread_id: 'thread-1', hidden: false }]);
});

it('rejects when the database refuses the write, while the best-effort write still swallows it', async() => { // risk: lost inbound DMs — a swallowed error must not look like a stored row
  f.db = new PGlite(); // no conversation_history table: the insert fails

  await expect(ConversationHistoryModel.recordConversationStrict(row)).rejects.toThrow();
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await expect(ConversationHistoryModel.recordConversation(row)).resolves.toBeUndefined();
  expect(error).toHaveBeenCalled();
});

it('rejects when the client returns no row (shutting down)', async() => { // risk: lost inbound DMs — an empty result is not a stored row
  f.db = new PGlite();
  await ConversationHistoryModel.ensureTable();
  f.shuttingDown = true;

  await expect(ConversationHistoryModel.recordConversationStrict(row)).rejects.toThrow('Conversation history row was not stored');
  f.shuttingDown = false;
  expect((await f.db.query('SELECT id FROM conversation_history')).rows).toEqual([]);
});

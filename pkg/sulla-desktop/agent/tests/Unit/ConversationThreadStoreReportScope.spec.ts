// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadReportMessagesForThreadWith } from '../../database/models/ConversationThreadStore';

const pg = new PGlite();
const db = {
  query: async(text: string, params?: any[]) => {
    const result = await pg.query(text, params ?? []);
    return { rows: result.rows as any[], rowCount: result.affectedRows ?? null };
  },
};

beforeAll(async() => {
  await pg.exec(`
    CREATE TABLE conversation_history (
      id TEXT PRIMARY KEY, thread_id TEXT, type TEXT NOT NULL, source TEXT,
      last_active_at TIMESTAMPTZ, thread_state JSONB,
      hidden BOOLEAN NOT NULL DEFAULT FALSE, status TEXT DEFAULT 'active', deleted_at TIMESTAMPTZ
    );
    CREATE TABLE conversation_messages (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversation_history(id),
      seq BIGINT GENERATED ALWAYS AS IDENTITY, kind TEXT, deleted_at TIMESTAMPTZ,
      position INTEGER, payload JSONB
    );
  `);
});
afterAll(() => pg.close());
beforeEach(async() => {
  await pg.exec('TRUNCATE conversation_messages, conversation_history CASCADE');
  await pg.query(`
    INSERT INTO conversation_history (id, thread_id, type, source, last_active_at, thread_state) VALUES
      ('conversation-a', 'thread-a', 'chat', 'desktop', now(), '{"thread":{"id":"thread-a"}}'),
      ('conversation-b', 'thread-b', 'chat', 'desktop', now(), '{"thread":{"id":"thread-b"}}')
  `);
  await pg.query(`
    INSERT INTO conversation_messages (id, conversation_id, kind, position, payload) VALUES
      ('a-report', 'conversation-a', 'proactive', 0, '{"id":"a-report","result":{"items":[{"jobId":"job-a","taskIndex":0,"report":"thread a"}]}}'),
      ('b-report', 'conversation-b', 'proactive', 0, '{"id":"b-report","result":{"items":[{"jobId":"job-b","taskIndex":0,"report":"thread b"}]}}')
  `);
});

describe('conversation report transcript thread scope', () => {
  it('returns only reports whose persisted header belongs to the requested thread', async() => {
    // risk: a caller pairs one chat's thread id with another chat's conversation id.
    await expect(loadReportMessagesForThreadWith(db, 'thread-a', 'conversation-a')).resolves.toEqual([
      { item: { jobId: 'job-a', taskIndex: 0, report: 'thread a' }, messageId: 'a-report' },
    ]);
    await expect(loadReportMessagesForThreadWith(db, 'thread-a', 'conversation-b')).resolves.toEqual([]);
    await expect(loadReportMessagesForThreadWith(db, 'thread-a', 'thread-b')).resolves.toEqual([]);
    await expect(loadReportMessagesForThreadWith(db, 'thread-a', 'thread-a')).resolves.toEqual([
      { item: { jobId: 'job-a', taskIndex: 0, report: 'thread a' }, messageId: 'a-report' },
    ]);
  });
});

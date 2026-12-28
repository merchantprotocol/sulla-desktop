// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { QuestionChatSyncRepository } from '../../../repositories/QuestionChatSyncRepository';

// Story: When Jonathon answers a question card by typing in chat, from the desktop tab OR from his paired phone, the card is recognised as answered in chat
// Asked: 2026-12-28 · Source: PO chat "platform bugs I hit repeatedly" (bug 3, PR #4710: "No human chat reply was found" for phone answers)
// Catches: hasHumanReplyAfter missing a phone reply / linked-tab reply (card cannot be resolved), or counting non-human rows (card wrongly settled)

const THREAD = 'thread_1790000000000_abc123';
const CARD_AT = 1_800_000_000_000; // when the question card was created
const at = (offsetMs: number) => new Date(CARD_AT + offsetMs).toISOString();
const DERIVED_ID = `msg_${ 'a1'.repeat(16) }`;
const PHONE_ID = '3f2b8c1e-9d4a-4e0b-8a57-1c2d3e4f5a6b';

describe('QuestionChatSyncRepository.hasHumanReplyAfter', () => {
  let db: PGlite;
  let repo: QuestionChatSyncRepository;

  beforeAll(async() => {
    db = new PGlite();
    await db.exec(`
      CREATE TABLE conversation_history (
        id TEXT PRIMARY KEY, thread_id TEXT, type TEXT NOT NULL DEFAULT 'chat', source TEXT,
        deleted_at TIMESTAMPTZ, thread_state JSONB
      );
      CREATE TABLE conversation_messages (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL, kind TEXT, payload JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), deleted_at TIMESTAMPTZ
      );
      CREATE TABLE claude_messages (
        id TEXT PRIMARY KEY, contractor_id TEXT NOT NULL DEFAULT 'c1', conversation_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user',
        content TEXT NOT NULL DEFAULT 'hi', status TEXT NOT NULL DEFAULT 'sent', routed_to TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), deleted_at TIMESTAMPTZ
      );
      CREATE TABLE agent_job_tasks (job_id TEXT, task_index INTEGER, thread_id TEXT);
    `);
    repo = new QuestionChatSyncRepository({ query: async<T>(sql: string, params?: unknown[]) => (await db.query(sql, params as any[])).rows as T[] });
  });
  afterAll(async() => { await db.close() });
  beforeEach(async() => { await db.exec('DELETE FROM conversation_messages; DELETE FROM conversation_history; DELETE FROM claude_messages; DELETE FROM agent_job_tasks;') });

  const receipt = (id: string, overrides: { createdAt?: string; status?: string; routedTo?: string | null; deleted?: boolean; role?: string } = {}) => db.query(
    `INSERT INTO claude_messages (id, conversation_id, role, status, routed_to, created_at, deleted_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, THREAD, overrides.role ?? 'user', overrides.status ?? 'sent', overrides.routedTo === undefined ? 'desktop' : overrides.routedTo,
      overrides.createdAt ?? at(5_000), overrides.deleted ? at(6_000) : null]);

  async function tab(id: string, opts: { backendThreadId?: string; source?: string | null; message?: boolean } = {}) {
    await db.query(`INSERT INTO conversation_history (id, thread_id, type, source, thread_state) VALUES ($1, NULL, 'chat', $2, $3::jsonb)`,
      [id, opts.source ?? null, JSON.stringify({ thread: { backendThreadId: opts.backendThreadId ?? null } })]);
    if (opts.message !== false) {
      await db.query(`INSERT INTO conversation_messages (id, conversation_id, role, kind, payload, created_at) VALUES ($1, $2, 'user', 'user', '{}'::jsonb, $3)`,
        [`${ id }:user_1`, id, at(5_000)]);
    }
  }

  const replied = () => repo.hasHumanReplyAfter(THREAD, CARD_AT);

  it('counts an answer sent from the paired phone (relay receipt with the phone\'s own uuid id)', async() => {
    await receipt(PHONE_ID);
    expect(await replied()).toBe(true);
  });

  it('does not count system/keyboard mirror rows that use the derived msg_<32 hex> id', async() => {
    await receipt(DERIVED_ID);
    expect(await replied()).toBe(false);
  });

  it('does not count a receipt from before the card, a deleted one, one not yet sent, or one not routed to desktop', async() => {
    await receipt(PHONE_ID, { createdAt: at(-5_000) });
    await receipt('b-deleted', { deleted: true });
    await receipt('c-pending', { status: 'pending' });
    await receipt('d-cloud', { routedTo: 'cloud' });
    await receipt('e-assistant', { role: 'assistant' });
    expect(await replied()).toBe(false);
  });

  it('counts a user message typed in a chat tab linked to the thread through backendThreadId', async() => {
    await tab('tab_linked', { backendThreadId: THREAD });
    expect(await replied()).toBe(true);
  });

  it('does not count a message in a tab linked to a different thread, or in a thread-placeholder tab', async() => {
    await tab('tab_other', { backendThreadId: 'thread_other' });
    await tab('tab_placeholder', { backendThreadId: THREAD, source: 'thread-placeholder' });
    expect(await replied()).toBe(false);
  });

  it('never counts replies on a delegated agent-job thread, even with a phone-style receipt', async() => {
    await db.query(`INSERT INTO agent_job_tasks (job_id, task_index, thread_id) VALUES ('job-1', 0, $1)`, [THREAD]);
    await receipt(PHONE_ID);
    await tab('tab_linked', { backendThreadId: THREAD });
    expect(await replied()).toBe(false);
  });
});

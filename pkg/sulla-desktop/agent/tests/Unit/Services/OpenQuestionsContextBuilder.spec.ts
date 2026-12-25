// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { DecisionExpiryRepository } from '../../../repositories/DecisionExpiryRepository';
import { QuestionChatSyncRepository } from '../../../repositories/QuestionChatSyncRepository';
import { OpenQuestionsContextBuilder } from '../../../services/OpenQuestionsContextBuilder';
import { RecallDedupe } from '../../../utils/recallDedupe';

describe('OpenQuestionsContextBuilder & 7-day inbox TTL (PGlite)', () => {
  let db: PGlite;
  let queryClient: { query<T>(sql: string, params?: unknown[]): Promise<T[]> };

  beforeEach(async() => {
    db = new PGlite();
    await db.exec(`
      CREATE TABLE human_decisions (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL DEFAULT 's1',
        status TEXT NOT NULL,
        record JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE TABLE agent_jobs (
        job_id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'running',
        parent_thread_id TEXT,
        parent_channel TEXT,
        parent_job_id TEXT,
        visibility TEXT,
        tasks JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE agent_job_tasks (
        job_id TEXT NOT NULL,
        task_index INTEGER NOT NULL,
        thread_id TEXT,
        label TEXT,
        agent_id TEXT,
        visibility TEXT,
        task_status TEXT,
        PRIMARY KEY (job_id, task_index)
      );
    `);
    queryClient = {
      query: async<T>(sql: string, params?: unknown[]) => (await db.query(sql, params)).rows as T[],
    };
  });

  afterEach(async() => {
    await db.close();
  });

  async function insertDecision(id: string, record: Record<string, unknown>, sessionId = 's1'): Promise<void> {
    await db.query(
      'INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb)',
      [id, sessionId, String(record.status ?? 'pending'), JSON.stringify(record)],
    );
  }

  it('returns empty string when there are no open inbox questions', async() => {
    const builder = new OpenQuestionsContextBuilder(new QuestionChatSyncRepository(queryClient));
    expect(await builder.buildForThread('thread-1')).toBe('');
    expect(await builder.buildForThread('')).toBe('');
  });

  it('formats only open inbox questions and task cards with age and ids', async() => {
    const now = 1_800_000_000_000;
    await insertDecision('q-open', {
      id:             'q-open',
      conversationId: 'thread-1',
      kind:           'question',
      status:         'pending',
      attention:      'active',
      title:          'Deploy Track B?',
      createdAt:      now - 2 * 60 * 60_000,
      payload:        { answerRoute: 'inbox', askedVia: 'ask_user_question' },
      questions:      [{ question: 'Deploy Track B?', options: [{ label: 'Yes' }] }],
    });
    await insertDecision('q-task', {
      id:             'q-task',
      conversationId: 'thread-1',
      kind:           'question',
      status:         'pending',
      attention:      'active',
      title:          'Reload Chrome extension',
      createdAt:      now - 3 * 24 * 60 * 60_000,
      payload:        { answerRoute: 'inbox', askedVia: 'ask_user_question' },
      questions:      [{ question: 'Reload Chrome extension', task: true, options: [{ label: 'Done' }] }],
    });
    // Excluded: dismissed, answered, expired, approval, other thread, publish request
    await insertDecision('q-dismissed', {
      id: 'q-dismissed', conversationId: 'thread-1', kind: 'question', status: 'pending', attention: 'dismissed',
      title: 'Dismissed', createdAt: now, payload: { answerRoute: 'inbox' },
    });
    await insertDecision('q-expired', {
      id: 'q-expired', conversationId: 'thread-1', kind: 'question', status: 'expired',
      title: 'Expired', createdAt: now, payload: { answerRoute: 'inbox' },
    });
    await insertDecision('a-approval', {
      id: 'a-approval', conversationId: 'thread-1', kind: 'approval', status: 'pending', attention: 'active',
      title: 'Approval', createdAt: now, payload: { answerRoute: 'inbox' },
    });
    await insertDecision('q-other', {
      id: 'q-other', conversationId: 'thread-2', kind: 'question', status: 'pending', attention: 'active',
      title: 'Other thread', createdAt: now, payload: { answerRoute: 'inbox' },
    });
    await insertDecision('q-publish', {
      id: 'q-publish', conversationId: 'thread-1', kind: 'question', status: 'pending', attention: 'active',
      title: 'Publish', createdAt: now, payload: { answerRoute: 'inbox', filesPublishRequestId: 'pub-1' },
    });

    const context = await new OpenQuestionsContextBuilder(new QuestionChatSyncRepository(queryClient)).buildForThread('thread-1', now);
    expect(context).toContain('id=q-open | age=2h | type=question | "Deploy Track B?"');
    expect(context).toContain('id=q-task | age=3d | type=task | "Reload Chrome extension"');
    expect(context).toContain('resolveAnsweredInChat');
    expect(context).toContain('dismissOutdatedInChat');
    expect(context).not.toContain('q-dismissed');
    expect(context).not.toContain('q-expired');
    expect(context).not.toContain('a-approval');
    expect(context).not.toContain('q-other');
    expect(context).not.toContain('q-publish');
  });

  it('expires inbox questions older than 7 days as stale_ttl while keeping newer ones open', async() => {
    const now = 1_800_000_000_000;
    const sevenDays = DecisionExpiryRepository.INBOX_STALE_TTL_MS;
    await insertDecision('q-old', {
      id:             'q-old',
      conversationId: 'thread-1',
      kind:           'question',
      status:         'pending',
      attention:      'active',
      title:          'Forgotten card',
      createdAt:      now - sevenDays - 1_000,
      expiresAt:      now - sevenDays,
      payload:        { answerRoute: 'inbox' },
    });
    await insertDecision('q-fresh', {
      id:             'q-fresh',
      conversationId: 'thread-1',
      kind:           'question',
      status:         'pending',
      attention:      'active',
      title:          'Recent card',
      createdAt:      now - sevenDays + 60_000,
      expiresAt:      now - 1_000,
      payload:        { answerRoute: 'inbox' },
    });

    const expiryRepo = new DecisionExpiryRepository(queryClient);
    const expired = await expiryRepo.expireOpenDecisions('s1', now);
    expect(expired.map(r => r.id)).toEqual(['q-old']);
    expect(expired[0]).toMatchObject({
      status:        'expired',
      expiredReason: DecisionExpiryRepository.STALE_TTL,
    });
    expect(expired[0].attention).toBeUndefined();

    const freshRows = await queryClient.query<{ status: string; record: Record<string, unknown> }>(
      'SELECT status, record FROM human_decisions WHERE id = $1',
      ['q-fresh'],
    );
    expect(freshRows[0].status).toBe('pending');
    expect(freshRows[0].record.attention).toBe('active');
  });

  it('dedupes unchanged <open_questions> blocks and resends when open cards change', () => {
    const dedupe = new RecallDedupe();
    const blockA = '<open_questions>\n- id=q1 | age=1h | type=question | "First?"\n</open_questions>';
    const blockB = '<open_questions>\n- id=q2 | age=1m | type=question | "Second?"\n</open_questions>';
    expect(dedupe.dedupe('t1', 's1', blockA)).toContain('id=q1');
    expect(dedupe.dedupe('t1', 's1', blockA).trim()).toBe('');
    expect(dedupe.dedupe('t1', 's1', blockB)).toContain('id=q2');
  });
});

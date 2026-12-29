// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { PostgresConnection } from '@sulla/foundation/postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentJobRepository } from '../../../app/Repositories/AgentJobRepository';
import { PendingDecisionRepository } from '../../../repositories/PendingDecisionRepository';
import { TestDatabase } from '../../Support/TestDatabase';

import type { DecisionRecord } from '@pkg/shared/decisions';

type DecisionQuery = ConstructorParameters<typeof PendingDecisionRepository>[0]['query'];

class DecisionQueryFixture {
  readonly spy;

  constructor(implementation: (...args: Parameters<DecisionQuery>) => Promise<unknown[]>) {
    this.spy = vi.fn(implementation);
  }

  async query<T>(...args: Parameters<DecisionQuery>): Promise<T[]> {
    // Fixtures supply the rows for the repository's expected SQL projection.
    return await this.spy(...args) as T[];
  }
}

describe('PendingDecisionRepository', () => {
  it('narrows thread routing through indexed task rows before reading its task JSON', async() => {
    // risk: authorization — omitted persisted route fields can send a decision to a blocked sync-spawn parent or misclassify a pruned parent as a root chat.
    const task = { jobId: 'child-job', taskIndex: 0, jobStatus: 'running', taskStatus: 'running', spawnMode: 'sync', parentJobId: 'missing-parent-job' };
    const client = new DecisionQueryFixture(async() => [task]);
    const repository = new PendingDecisionRepository(client);

    await expect(repository.taskForThread('child-thread')).resolves.toMatchObject(task);
    const [sql, params] = client.spy.mock.calls[0];
    expect(sql).toContain('WITH candidate_tasks AS MATERIALIZED');
    expect(sql).toContain('FROM agent_job_tasks');
    expect(sql).toContain('WHERE thread_id = $1 AND thread_id IS NOT NULL');
    expect(sql).toContain('(j.tasks -> candidate.task_index)->>\'spawnMode\' AS "spawnMode"');
    expect(sql).toContain('j.parent_job_id AS "parentJobId"');
    expect(sql).toContain('ORDER BY j.created_at DESC, candidate.task_index ASC LIMIT 1');
    expect(sql).toContain('COALESCE(candidate.visibility, j.visibility) AS visibility');
    expect(sql).toContain(`COALESCE(((j.tasks -> candidate.task_index)->>'promotedToTab')::boolean, FALSE) AS "promotedToTab"`);
    expect(sql).toContain(`(j.visibility = 'tab' OR candidate.visibility = 'tab' OR COALESCE(((j.tasks -> candidate.task_index)->>'promotedToTab')::boolean, FALSE)) AS visible`);
    expect(sql).not.toContain('parent_job_detached');
    expect(sql).not.toMatch(/jsonb_array_elements\s*\(\s*j\.tasks/i);
    expect(params).toEqual(['child-thread']);
  });

  it('reuses the pending Decide approval for a Files publish request', async() => {
    // risk: irreversible side effects — retrying publication must not create duplicate human approvals.
    const record = { id:'decision-1', kind:'approval', status:'pending' } as any;
    const calls: unknown[][] = [];
    const repository = new PendingDecisionRepository({ query: async(_sql, params = []) => { calls.push(params); return [{ record }] } });
    await expect(repository.findApproval('session-1', 'filesPublishRequestId', 'request-1', 123)).resolves.toBe(record);
    expect(calls).toEqual([['session-1', 'filesPublishRequestId', 'request-1', 123]]);
  });

  it('loads a child-thread approval from the root transcript using persisted ancestry', async() => {
    // risk: authorization — a root-chat card must resolve the decision owned by its exact child, not drop it or title-match another thread.
    const record = {
      id: 'child-approval', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      kind: 'approval', status: 'pending',
    } as any;
    const client = new DecisionQueryFixture(async(sql, params = []) =>
      sql.includes("COALESCE(record->'relatedConversationIds'") && params[0] === 'root-thread' && Array.isArray(params[1]) && params[1].includes('child-approval')
        ? [{ record }] : []);
    const repository = new PendingDecisionRepository(client);

    await expect(repository.listTranscriptDecisions('root-thread', ['child-approval'])).resolves.toEqual([record]);
    expect(client.spy).toHaveBeenCalledWith(expect.stringContaining("COALESCE(record->'relatedConversationIds'"), ['root-thread', ['child-approval']]);
  });

  it('loads bounded past descendant decisions by exact root ancestry without changing Files history', async() => {
    // risk: consent integrity — old descendant outcomes must return after reload without pulling unrelated chats or Files-publish history.
    const record = { id: 'old-child-decision', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'], kind: 'approval', status: 'approved' } as any;
    const client = new DecisionQueryFixture(async() => [{ record }]);
    const repository = new PendingDecisionRepository(client);

    await expect(repository.listDescendantTranscriptHistory('root-thread', 5_000)).resolves.toEqual([record]);
    const [sql, params] = client.spy.mock.calls[0];
    expect(sql).toContain("record->>'conversationId'<>$1");
    expect(sql).toContain("COALESCE(record->'relatedConversationIds','[]'::jsonb) ? $1");
    expect(sql).toContain("NULLIF(record#>>'{payload,filesPublishRequestId}','') IS NULL");
    expect(sql).toContain('ORDER BY (record->>\'createdAt\')::bigint DESC,id DESC LIMIT $2');
    expect(params?.[0]).toBe('root-thread');
    expect(params?.[1]).toBe(1_000);
  });

  it('expires durable Files approvals and returns the changed decision for subscribers', async() => {
    // risk: irreversible side effects — a publish approval that expires after restart must transition to expired so Files rejects it.
    const expired = { id: 'files-expired', kind: 'approval', status: 'expired', payload: { filesPublishRequestId: 'request-1' } } as any;
    const client = new DecisionQueryFixture(async() => [{ record: expired }]);
    const repository = new PendingDecisionRepository(client);

    await expect(repository.expireOpenDecisions('new-session', 500)).resolves.toEqual([expired]);
    const [sql, params] = client.spy.mock.calls[0];
    expect(sql).toContain("NULLIF(record#>>'{payload,filesPublishRequestId}','') IS NOT NULL");
    expect(sql).toContain('RETURNING record');
    expect(params).toEqual(['new-session', 500, 500 - 24 * 60 * 60 * 1000]);
  });

  it('includes system decision envelopes in every durable answer-mailbox claim and recovery filter', async() => {
    // risk: user communication — a parent answer must survive retries and process recovery without being treated as a human keyboard answer.
    const queries: string[] = [];
    const repository = new PendingDecisionRepository({ query: async(sql) => { queries.push(sql); return [] } });
    await repository.pendingAnswerTargets();
    await repository.startAnswers([{ id: 'decision-answer:q', attempt: 'attempt' }], 'asker');
    await repository.finishAnswers([{ id: 'decision-answer:q', attempt: 'attempt' }], 'asker', true);
    await repository.recoverInterruptedAnswers();
    expect(queries).toHaveLength(4);
    expect(queries.every(sql => sql.includes("kind IN ('human','decision')"))).toBe(true);
  });

  it('stores a non-human answer as a named system decision envelope, never as you/human', async() => {
    // risk: identity integrity — an agent's answer must not be laundered into human keyboard input.
    const record = { id: 'question-agent-answer', conversationId: 'chat', channel: 'sulla-desktop', kind: 'question', status: 'pending', answeredBy: { kind: 'agent', agentId: 'coding-manager', label: 'Coding Manager' } } as any;
    const client = new DecisionQueryFixture(async() => [{ record }]);
    const repository = new PendingDecisionRepository(client);
    await repository.queueLateAnswer(record, [{ question: 'Color?', selected: ['Blue'] }], '[Decision answered by Coding Manager]\nPick a color\nColor?: Blue');
    const [sql, params] = client.spy.mock.calls[0];
    expect(sql).toContain("SELECT $4,record->>'channel',$13,$9,$10");
    expect(params?.[8]).toBe('system:decision');
    expect(params?.[9]).toBe('decision');
    expect(params?.[4]).toBe('[Decision answered by Coding Manager]\nPick a color\nColor?: Blue');
    expect(JSON.parse(String(params?.[7]))).toEqual(record.answeredBy);
    expect(sql).not.toContain("'you','human'");
  });

  it('binds agent late-answer writes to any verified ancestor thread, not the current holder', async() => {
    // risk: authorization — a persisted ancestor can answer without holder exclusivity, while an unrelated thread cannot.
    const record = { id: 'ancestor-agent-answer', conversationId: 'chat', channel: 'sulla-desktop', kind: 'question', status: 'expired',
      route: { authority: 'any', chain: [{ kind: 'agent', threadId: 'parent-thread' }, { kind: 'agent', threadId: 'root-thread' }, { kind: 'human', threadId: 'chat' }], holderIndex: 0 },
      answeredBy: { kind: 'agent', threadId: 'root-thread' } } as any;
    const client = new DecisionQueryFixture(async() => []);
    const repository = new PendingDecisionRepository(client);
    await repository.queueLateAnswer(record, [{ question: 'Color?', selected: ['Blue'] }], 'Parent answer');
    await repository.recordJobAnswer(record, [{ question: 'Color?', selected: ['Blue'] }]);

    expect(client.spy).toHaveBeenCalledTimes(2);
    const [chatSql] = client.spy.mock.calls[0];
    const [jobSql] = client.spy.mock.calls[1];
    expect(chatSql).toContain("ancestor->>'kind'='agent' AND ancestor->>'threadId'=$11");
    expect(jobSql).toContain("ancestor->>'kind'='agent' AND ancestor->>'threadId'=$5");
    expect(chatSql).not.toMatch(/holderIndex|authority.*any/i);
    expect(jobSql).not.toMatch(/holderIndex|authority.*any/i);
    expect(client.spy.mock.calls[0][1]?.[10]).toBe('root-thread');
    expect(client.spy.mock.calls[1][1]?.[4]).toBe('root-thread');
  });

  it('admits one human retry of an answered row whose delivery was interrupted', async() => {
    // risk: data accuracy — the retry CAS matches only an active, interrupted, answered row and the same update closes it.
    const client = new DecisionQueryFixture(async() => []);
    await new PendingDecisionRepository(client).queueLateAnswer({ id: 'd', conversationId: 'c', status: 'answered', answeredBy: { kind: 'human' } } as any,
      [{ question: 'Q', selected: ['A'] }], 'retry');
    const [sql, params] = client.spy.mock.calls[0];
    expect(sql).toContain("status='answered' AND record->>'answerDelivery'='interrupted' AND record->>'attention'='active' AND $8::jsonb->>'kind'='human'");
    expect(sql).toContain("jsonb_build_object('status','answered','attention','answered','answerDelivery',$14::text");
    expect(params?.[13]).toBe('queued');
  });

  it('marks a successfully sent delegated answer delivered only while queued', async() => {
    // risk: user communication — a successful job-mailbox send must not leave a permanently queued decision receipt.
    const client = new DecisionQueryFixture(async() => [{ id: 'decision-1' }]);
    const repository = new PendingDecisionRepository(client);
    await expect(repository.markJobAnswerDelivered('decision-1')).resolves.toBe(true);
    expect(client.spy).toHaveBeenCalledOnce();
    const [sql, params] = client.spy.mock.calls[0];
    expect(sql).toContain("jsonb_set(record,'{answerDelivery}','\"delivered\"')");
    expect(sql).toContain("record->>'answerDelivery'='queued'");
    expect(params).toEqual(['decision-1']);
  });
});

describe('PendingDecisionRepository.findConversation against PGlite', () => {
  let pg: PGlite;
  let repository: PendingDecisionRepository;

  beforeAll(async() => {
    pg = new PGlite();
    await pg.exec(`
      CREATE TABLE conversation_history (
        id TEXT PRIMARY KEY, thread_id TEXT, type TEXT NOT NULL, agent_id TEXT, hidden BOOLEAN DEFAULT FALSE,
        source TEXT, deleted_at TIMESTAMPTZ, last_active_at TIMESTAMPTZ DEFAULT now(), thread_state JSONB
      );
    `);
    repository = new PendingDecisionRepository({
      query: async<T>(sql: string, params?: unknown[]) => (await pg.query(sql, params)).rows as T[],
    });
  }, 60_000);

  afterAll(async() => { await pg?.close() });

  beforeEach(async() => { await pg.exec('DELETE FROM conversation_history') });

  async function insertConversation(row: {
    id: string; threadId?: string | null; type: string; agentId?: string | null; hidden?: boolean;
    source?: string | null; deletedAt?: string | null; lastActiveAt?: string; threadState?: Record<string, unknown> | null;
  }) {
    await pg.query(
      `INSERT INTO conversation_history (id, thread_id, type, agent_id, hidden, source, deleted_at, last_active_at, thread_state)
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, COALESCE($8::timestamptz, now()), $9::jsonb)`,
      [row.id, row.threadId ?? null, row.type, row.agentId ?? null, row.hidden ?? false, row.source ?? null,
        row.deletedAt ?? null, row.lastActiveAt ?? null, row.threadState ? JSON.stringify(row.threadState) : null],
    );
  }

  it('finds a visible top-level Desktop chat tab by thread_state backendThreadId alongside its graph row', async() => {
    // risk: user communication — top-level Desktop chat tabs store backendThreadId in thread_state while the graph row has type='graph'.
    await insertConversation({
      id: 'tab-1', type: 'chat', threadId: 't_ui_1', hidden: false, agentId: 'sulla-desktop',
      threadState: { thread: { id: 't_ui_1', backendThreadId: 'thread_backend_1' } },
    });
    await insertConversation({
      id: 'thread_backend_1', type: 'graph', threadId: 'thread_backend_1', hidden: false, agentId: 'sulla-desktop',
    });

    await expect(repository.findConversation('thread_backend_1')).resolves.toEqual({ id: 'tab-1' });
  });

  it('prefers a direct id/thread_id match over a newer backendThreadId match even when thread_id is null', async() => {
    // risk: deterministic routing — a direct chat row must beat a newer backendThreadId-only row, including with NULL thread_id.
    await insertConversation({
      id: 'tab-indirect', type: 'chat', threadId: null, hidden: false, lastActiveAt: '2026-12-10T13:00:00Z',
      threadState: { thread: { backendThreadId: 'thread_backend_2' } },
    });
    await insertConversation({
      id: 'tab-direct', type: 'chat', threadId: 'thread_backend_2', hidden: false, lastActiveAt: '2026-12-10T11:00:00Z',
    });

    await expect(repository.findConversation('thread_backend_2')).resolves.toEqual({ id: 'tab-direct' });
  });

  it('excludes deleted chats, hidden non-placeholders, and non-exact hidden placeholders matching backendThreadId', async() => {
    // risk: lifecycle safety — deleted/hidden tabs must never resolve via backendThreadId, and hidden placeholders stay strictly pinned to id=thread_id=$1.
    await insertConversation({
      id: 'tab-deleted', type: 'chat', threadId: 't_ui_del', hidden: false, deletedAt: '2026-12-10T12:00:00Z',
      threadState: { thread: { id: 't_ui_del', backendThreadId: 'thread_deleted' } },
    });
    await insertConversation({
      id: 'tab-hidden', type: 'chat', threadId: 't_ui_hid', hidden: true, source: null,
      threadState: { thread: { id: 't_ui_hid', backendThreadId: 'thread_hidden' } },
    });
    await insertConversation({
      id: 'placeholder-other', type: 'chat', threadId: 'placeholder-other', hidden: true, source: 'thread-placeholder',
      threadState: { thread: { id: 'placeholder-other', backendThreadId: 'thread_placeholder_state' } },
    });
    await insertConversation({
      id: 'placeholder-exact', type: 'chat', threadId: 'placeholder-exact', hidden: true, source: 'thread-placeholder',
    });

    await expect(repository.findConversation('thread_deleted')).resolves.toBeNull();
    await expect(repository.findConversation('thread_hidden')).resolves.toBeNull();
    await expect(repository.findConversation('thread_hidden', { allowHiddenPlaceholder: true })).resolves.toBeNull();
    await expect(repository.findConversation('thread_placeholder_state', { allowHiddenPlaceholder: true })).resolves.toBeNull();
    await expect(repository.findConversation('placeholder-exact')).resolves.toBeNull();
    await expect(repository.findConversation('placeholder-exact', { allowHiddenPlaceholder: true })).resolves.toEqual({ id: 'placeholder-exact' });
  });

  it('prefers a visible backendThreadId chat tab over an exact hidden thread-placeholder', async() => {
    // risk: lifecycle safety — once a real visible chat tab owns the backend thread, it must outrank any hidden placeholder.
    await insertConversation({
      id: 'thread_backend_3', type: 'chat', threadId: 'thread_backend_3', hidden: true, source: 'thread-placeholder',
      lastActiveAt: '2026-12-10T13:00:00Z',
    });
    await insertConversation({
      id: 'tab-visible', type: 'chat', threadId: 't_ui_3', hidden: false, lastActiveAt: '2026-12-10T11:00:00Z',
      threadState: { thread: { id: 't_ui_3', backendThreadId: 'thread_backend_3' } },
    });

    await expect(repository.findConversation('thread_backend_3', { allowHiddenPlaceholder: true })).resolves.toEqual({ id: 'tab-visible' });
  });
});

const databaseDescribe = TestDatabase.available() ? describe : describe.skip;
databaseDescribe('PendingDecisionRepository human override delivery against PostgreSQL', () => {
  const database = new TestDatabase();
  const capturedQueries: string[] = [];
  const repository = new PendingDecisionRepository({ query: async(sql, params) => {
    capturedQueries.push(sql);
    return database.query(sql, params) as any;
  } });
  let jobs: AgentJobRepository;

  beforeAll(async() => {
    await database.initialize();
    const connection = new PostgresConnection({ async query<T>(sql: string, bindings?: readonly unknown[]) {
      const rows = await database.query<T & Record<string, unknown>>(sql, [...(bindings ?? [])]);
      return { rows, rowCount: rows.length };
    } });
    jobs = new AgentJobRepository(connection);
  }, 60_000);
  afterAll(async() => { await database.dispose() });

  it('expires only the selected conversation or ranked IDs, without expiring live durable approvals or inbox questions', async() => {
    // risk: authorization and Files side effects — reading one chat must not close another chat's request.
    const root = `expiry-${ randomUUID() }`;
    const makeRow = (id: string, conversationId: string, patch: Partial<DecisionRecord> = {}): DecisionRecord => ({
      id: `${ root }-${ id }`, conversationId, kind: 'approval', status: 'pending', title: 'Request', channel: 'sulla-desktop',
      createdAt: 100, expiresAt: 200, ...patch,
    });
    const direct = makeRow('direct', root);
    const descendant = makeRow('descendant', `${ root }-child`, { relatedConversationIds: [root, `${ root }-child`] });
    const unrelated = makeRow('unrelated', `${ root }-other`);
    const durable = makeRow('durable', root, { expiresAt: 1_000, payload: { filesPublishRequestId: 'request-1' } });
    const inbox = makeRow('inbox', root, { kind: 'question', payload: { answerRoute: 'inbox' } });
    const records = [direct, descendant, unrelated, durable, inbox];

    try {
      for (const row of records) {
        await database.query('INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)',
          [row.id, 'previous-session', row.status, JSON.stringify(row)]);
      }
      const expired = await repository.expireOpenDecisions('current-session', 500, { conversationId: root });
      expect(expired.map(row => row.id).sort()).toEqual([descendant.id, direct.id]);
      await expect(repository.findById(unrelated.id)).resolves.toMatchObject({ status: 'pending' });
      await expect(repository.expireOpenDecisions('current-session', 500, { ids: [unrelated.id, durable.id, inbox.id] }))
        .resolves.toEqual([{ ...unrelated, status: 'expired' }]);
      await expect(repository.findById(durable.id)).resolves.toMatchObject({ status: 'pending' });
      await expect(repository.findById(inbox.id)).resolves.toMatchObject({ status: 'pending' });
    } finally {
      await database.query('DELETE FROM human_decisions WHERE id=ANY($1::text[])', [records.map(row => row.id)]);
    }
  });

  // Story: Unanswered questions expire on their own after 24 hours so Decide never fills with stale questions
  // Asked: 2026-12-24 · Source: Jonathon approved auto-archiving stale decision cards (Memory/sulla/goals.md)
  // Catches: inbox or top-level questions staying open forever, or the age rule expiring approvals, fresh questions, or settled rows
  it('expires open questions older than 24 hours as stale while keeping fresh questions, approvals, and settled rows', async() => {
    const prefix = `stale-question-${ randomUUID() }`;
    const now = Date.now();
    const old = now - (24 * 60 * 60 * 1000) - 1;
    const row = (name: string, patch: Partial<DecisionRecord> = {}): DecisionRecord => ({
      id: `${ prefix }-${ name }`, conversationId: `${ prefix }-top-level`, channel: 'sulla-desktop', kind: 'question',
      status: 'pending', title: name, createdAt: old, expiresAt: now + 60_000, attention: 'active',
      questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }], payload: { answerRoute: 'inbox' }, ...patch,
    } as DecisionRecord);
    const records = [
      row('old-inbox'),
      row('old-deferred', { status: 'deferred' }),
      row('old-top-level', { payload: {} }),
      row('fresh-inbox', { createdAt: now - 60_000 }),
      row('old-approval', { kind: 'approval', questions: undefined, payload: {} }),
      row('old-answered', { status: 'answered' }),
    ];
    try {
      for (const record of records) await database.query(
        'INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)',
        [record.id, 'current-session', record.status, JSON.stringify(record)],
      );

      const expired = await repository.expireOpenDecisions('current-session', now, { ids: records.map(record => record.id) });
      expect(expired.map(record => record.id).sort())
        .toEqual(['old-deferred', 'old-inbox', 'old-top-level'].map(name => `${ prefix }-${ name }`).sort());
      for (const record of expired) {
        expect(record).toMatchObject({ status: 'expired', expiredReason: 'stale_question' });
        expect(record).not.toHaveProperty('attention');
      }
      await expect(repository.findById(`${ prefix }-fresh-inbox`)).resolves.toMatchObject({ status: 'pending' });
      await expect(repository.findById(`${ prefix }-old-approval`)).resolves.toMatchObject({ status: 'pending' });
      await expect(repository.findById(`${ prefix }-old-answered`)).resolves.toMatchObject({ status: 'answered' });
    } finally {
      await database.query('DELETE FROM human_decisions WHERE id=ANY($1::text[])', [records.map(record => record.id)]);
    }
  });

  // Story: An agent's open Decide items expire when its exact asking task has ended so stale requests cannot be answered
  // Asked: 2026-12-10 · Source: DECIDE-EXPIRE-WITH-AGENT-BRIEF.md
  // Catches: ended, missing, or wrong task attribution leaving stale requests open or expiring a sibling task's live request
  // Story: Files publish approvals remain open after their asking agent ends so only their seven-day deadline governs publication consent
  // Asked: 2026-12-10 · Source: ACCEPTANCE-decide-expire-with-agent.md
  // Catches: an ended agent prematurely cancelling a Files publish approval
  // Story: Settled Decide items and existing scoped/deadline expiry keep their prior behavior
  // Asked: 2026-12-10 · Source: ACCEPTANCE-decide-expire-with-agent.md
  // Catches: the asker-ended sweep rewriting settled rows or escaping the requested read scope
  it('expires only open items owned by ended exact askers while preserving live, top-level, Files, and settled items', async() => {
    const prefix = `asker-expiry-${ randomUUID() }`;
    const jobId = `${ prefix }-job`;
    const threads = Array.from({ length: 8 }, (_, index) => `${ prefix }-thread-${ index }`);
    const statuses = ['completed', 'stopped', 'error', 'blocked', 'lost', 'running', 'parked', 'queued'];
    const now = Date.now();
    const ids: string[] = [];
    const row = (name: string, patch: Partial<DecisionRecord> = {}): DecisionRecord => {
      const record = {
        id: `${ prefix }-${ name }`, conversationId: `${ prefix }-top-level`, channel: 'sulla-desktop', kind: 'approval',
        status: 'pending', title: name, createdAt: now, expiresAt: now + 60_000, ...patch,
      } as DecisionRecord;
      ids.push(record.id);
      return record;
    };
    const records = [
      ...statuses.map((status, taskIndex) => row(`task-${ status }`, {
        conversationId: threads[taskIndex], kind: taskIndex === 0 ? 'question' : 'approval',
        ...(taskIndex === 0 ? { questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] } : {}),
        payload: { askerJobId: jobId, askerTaskIndex: String(taskIndex), ...(taskIndex === 0 ? { answerRoute: 'inbox' } : {}) },
      })),
      row('missing-explicit', { payload: { askerJobId: `${ prefix }-deleted`, askerTaskIndex: '0' } }),
      row('requested-by-ended', { requestedBy: { agentId: 'worker', jobId, taskIndex: 1 } }),
      row('legacy-ended', { conversationId: threads[2] }),
      row('legacy-alive', { conversationId: threads[5] }),
      row('top-level-unmapped'),
      row('files-request', { payload: { askerJobId: jobId, askerTaskIndex: '0', filesPublishRequestId: 'request-1' } }),
      row('files-batch', { payload: { askerJobId: jobId, askerTaskIndex: '0', publishBatch: {
        authorityId: 'test-authority', items: [], results: {},
      } } }),
      row('already-answered', { status: 'answered', payload: { askerJobId: jobId, askerTaskIndex: '0' } }),
      row('already-approved', { status: 'approved', payload: { askerJobId: jobId, askerTaskIndex: '0' } }),
      row('already-denied', { status: 'denied', payload: { askerJobId: jobId, askerTaskIndex: '0' } }),
      row('ordinary-expired-question', { kind: 'question', status: 'expired', attention: 'active',
        questions: [{ question: 'Still answerable?', options: [{ label: 'Yes' }] }], payload: { answerRoute: 'inbox' } }),
      row('outside-scope', { payload: { askerJobId: jobId, askerTaskIndex: '0' } }),
      row('deadline', { expiresAt: now - 1 }),
    ];
    try {
      await jobs.insertJob({
        jobId, status: 'running', createdAt: now, finishedAt: null, taskCount: statuses.length,
        results: [], visibility: 'hidden', parentChannel: 'sulla-desktop', parentThreadId: `${ prefix }-parent`,
        tasks: statuses.map((status, index) => ({ agentId: 'worker', label: status, prompt: 'work', status, threadId: threads[index], spawnMode: 'async' })),
      } as any);
      for (const record of records) await database.query(
        'INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)',
        [record.id, 'current-session', record.status, JSON.stringify(record)],
      );

      const inScope = records.filter(record => record.id !== `${ prefix }-outside-scope`).map(record => record.id);
      const expired = await repository.expireOpenDecisions('current-session', now, { ids: inScope });
      const expiredIds = expired.map(record => record.id).sort();
      const expected = [
        ...statuses.slice(0, 5).map(status => `${ prefix }-task-${ status }`),
        `${ prefix }-missing-explicit`, `${ prefix }-requested-by-ended`, `${ prefix }-legacy-ended`, `${ prefix }-deadline`,
      ].sort();
      expect(expiredIds).toEqual(expected);
      expect(expired.filter(record => record.id !== `${ prefix }-deadline`))
        .toEqual(expect.arrayContaining(expected.filter(id => id !== `${ prefix }-deadline`).map(id => expect.objectContaining({ id, status: 'expired', expiredReason: 'asker_ended' }))));

      for (const name of ['task-running', 'task-parked', 'task-queued', 'legacy-alive', 'top-level-unmapped', 'files-request', 'files-batch', 'outside-scope']) {
        await expect(repository.findById(`${ prefix }-${ name }`)).resolves.toMatchObject({ status: 'pending' });
      }
      for (const status of ['answered', 'approved', 'denied']) {
        await expect(repository.findById(`${ prefix }-already-${ status }`)).resolves.toMatchObject({ status });
      }
      // Story: An asker-ended question is history rather than active, cannot be reused, while ordinary expired inbox questions stay late-answerable
      // Asked: 2026-12-10 · Source: Coding Manager follow-up for #3696
      // Catches: stale asker-ended questions returning to the active list or being reused, or ordinary late-answerable questions being closed
      const history = await repository.listForConversation(threads[0], { at: now + 1, id: 'zzzz' });
      expect(history).toContainEqual(expect.objectContaining({
        id: `${ prefix }-task-completed`, status: 'expired', expiredReason: 'asker_ended',
      }));
      expect(history.find(item => item.id === `${ prefix }-task-completed`)).not.toHaveProperty('attention');
      await expect(repository.findOpenQuestion({ conversationId: threads[0], channel: 'sulla-desktop', title: 'task-completed',
        questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }]})).resolves.toBeUndefined();
      const ordinaryExpired = await repository.findById(`${ prefix }-ordinary-expired-question`);
      expect(ordinaryExpired).toMatchObject({ status: 'expired', attention: 'active' });
      expect(ordinaryExpired).not.toHaveProperty('expiredReason');
    } finally {
      await database.query('DELETE FROM human_decisions WHERE id=ANY($1::text[])', [ids]);
      await database.query('DELETE FROM agent_jobs WHERE job_id=$1', [jobId]);
    }
  });

  it('resolves live and finished tasks, picks the newest duplicate thread, and returns null when missing', async() => {
    // risk: routing correctness — decision delivery must target the exact task row, including finished tasks, and never an older reused thread.
    const prefix = `indexed-decision-thread-${ randomUUID() }`;
    const liveJobId = `${ prefix }-live-job`;
    const finishedJobId = `${ prefix }-finished-job`;
    const olderJobId = `${ prefix }-older-job`;
    const latestJobId = `${ prefix }-latest-job`;
    const liveThread = `${ prefix }-live`;
    const finishedThread = `${ prefix }-finished`;
    const sharedThread = `${ prefix }-shared`;
    const jobIds = [liveJobId, finishedJobId, olderJobId, latestJobId];
    const now = Date.now();
    const insertJob = (jobId: string, createdAt: number, tasks: any[]) => jobs.insertJob({
      jobId, status: 'running', createdAt, finishedAt: null, taskCount: tasks.length,
      results: [], visibility: 'hidden', parentChannel: 'sulla-desktop', parentThreadId: `${ prefix }-parent`, tasks,
    } as any);

    try {
      await insertJob(liveJobId, now - 3_000, [{ agentId: 'worker', label: 'live lane', prompt: 'work', status: 'running', threadId: liveThread, spawnMode: 'async' }]);
      await insertJob(finishedJobId, now - 2_000, [{ agentId: 'worker', label: 'finished lane', prompt: 'work', status: 'completed', threadId: finishedThread, spawnMode: 'sync' }]);
      await database.query("UPDATE agent_jobs SET status='completed', finished_at=to_timestamp($2 / 1000.0) WHERE job_id=$1", [finishedJobId, now - 2_000]);
      await insertJob(olderJobId, now - 1_000, [{ agentId: 'older', label: 'older lane', prompt: 'work', status: 'running', threadId: sharedThread, spawnMode: 'sync' }]);
      await insertJob(latestJobId, now, [
        { agentId: 'other', label: 'other lane', prompt: 'work', status: 'running', threadId: `${ prefix }-other` },
        { agentId: 'latest', label: 'latest lane', prompt: 'work', status: 'running', threadId: sharedThread, spawnMode: 'async' },
      ]);

      capturedQueries.length = 0;
      await expect(repository.taskForThread(liveThread)).resolves.toMatchObject({
        jobId: liveJobId, jobStatus: 'running', taskIndex: 0, taskStatus: 'running', threadId: liveThread,
        parentChannel: 'sulla-desktop', parentThreadId: `${ prefix }-parent`, parentJobId: null,
        spawnMode: 'async', label: 'live lane', agentId: 'worker',
      });
      expect(await repository.taskForThread(finishedThread)).toMatchObject({
        jobId: finishedJobId, jobStatus: 'completed', taskIndex: 0, taskStatus: 'completed', threadId: finishedThread,
        spawnMode: 'sync', label: 'finished lane', agentId: 'worker',
      });
      expect(await repository.taskForThread(sharedThread)).toMatchObject({
        jobId: latestJobId, taskIndex: 1, taskStatus: 'running', threadId: sharedThread,
        spawnMode: 'async', label: 'latest lane', agentId: 'latest',
      });
      await expect(repository.taskForThread(`${ prefix }-missing`)).resolves.toBeNull();

      const sql = capturedQueries[0];
      expect(sql).toContain('WITH candidate_tasks AS MATERIALIZED');
      expect(sql).toContain('FROM agent_job_tasks');
      expect(sql).toContain('WHERE thread_id = $1 AND thread_id IS NOT NULL');
      expect(sql).not.toMatch(/jsonb_array_elements\s*\(\s*j\.tasks/i);
    } finally {
      await database.query('DELETE FROM agent_jobs WHERE job_id=ANY($1::text[])', [jobIds]);
    }
  });

  it('queues the asker delivery after settlement and removes it from retry once the ordinary user message is accepted', async() => {
    // risk: duplicate communication — a human answer must have one durable receipt, then leave no retryable inbox row after chat acceptance.
    const record: DecisionRecord = {
      id: 'human-override-postgres', conversationId: 'human-override-asker', channel: 'chat', title: 'Which option?',
      kind: 'question', status: 'pending', attention: 'active', createdAt: 1, expiresAt: 1_000_000,
      payload: { answerRoute: 'inbox', askerJobId: 'asker-job', askerTaskIndex: '2' },
      questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }],
      route: { authority: 'any', chain: [
        { threadId: 'parent-thread', channel: 'chat', agentId: 'manager', jobId: 'parent-job', taskIndex: 0, kind: 'agent' },
        { threadId: 'root-thread', channel: 'chat', agentId: 'human', kind: 'human' },
      ], holderIndex: 0, holderSince: 1, history: [] },
    };
    await database.query('INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)',
      [record.id, 'human-override-session', record.status, JSON.stringify(record)]);
    const answers = [{ question: 'Which?', selected: ['A'] }];
    const history = [{ threadId: 'root-thread', agentId: 'human', action: 'answered' as const, at: 2 }];

    expect(await repository.settleAs(record.id, 0, { kind: 'human' }, 'answered', {
      status: 'answered', attention: 'answered', answeredBy: { kind: 'human' }, answers,
    }, history)).toBe(true);
    const settled = await repository.findById(record.id);
    expect(settled).toMatchObject({ status: 'answered', attention: 'answered', answeredBy: { kind: 'human' }, answers });
    expect(settled?.answerDelivery).toBeUndefined();

    const message = '[Decision answered by your human]\n\nWhich option?\n\nWhich?\nOptions:\n1. A\n2. B\nAnswer: A';
    await expect(repository.queueLateAnswer(settled!, answers, message)).resolves.toMatchObject({
      status: 'answered', attention: 'answered', answerDelivery: 'queued', answeredBy: { kind: 'human' }, answers,
    });
    await expect(repository.pendingAnswerTargets()).resolves.toContainEqual({ channel: 'chat', threadId: record.conversationId });
    await expect(repository.markQuestionAnswerDelivered(record.id)).resolves.toBe(true);
    await expect(repository.pendingAnswerTargets()).resolves.not.toContainEqual({ channel: 'chat', threadId: record.conversationId });
    const inbox = await database.query('SELECT delivered_at FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ record.id }`]);
    expect(inbox[0]?.delivered_at).toBeTruthy();
  });

  it('re-queues an interrupted answered row exactly once for a human retry', async() => {
    // risk: data accuracy — a recovered-as-interrupted answer can be retried once; a concurrent second retry must not double-deliver.
    const id = `interrupted-retry-${ randomUUID() }`;
    const record: DecisionRecord = {
      id, conversationId: `interrupted-chat-${ id }`, channel: 'chat', title: 'Which?', kind: 'question', status: 'answered', attention: 'active',
      answerDelivery: 'interrupted', createdAt: 1, expiresAt: 10, answeredBy: { kind: 'human' }, answers: [{ question: 'Which?', selected: ['A'] }],
      payload: { answerRoute: 'inbox' }, questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }],
      route: { authority: 'any', holderIndex: 0, holderSince: 1, chain: [
        { threadId: 'parent', channel: 'chat', agentId: 'manager', kind: 'agent' },
        { threadId: 'root', channel: 'chat', agentId: 'human', kind: 'human' },
      ], history: [] },
    };
    await database.query('INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)', [id, 'retry-session', 'answered', JSON.stringify(record)]);
    const answers = [{ question: 'Which?', selected: ['B'] }];

    const [first, second] = await Promise.all([
      repository.queueLateAnswer({ ...record, answeredBy: { kind: 'human' } }, answers, 'retry one'),
      repository.queueLateAnswer({ ...record, answeredBy: { kind: 'human' } }, answers, 'retry two'),
    ]);

    expect([first, second].filter(Boolean)).toHaveLength(1);
    await expect(repository.findById(id)).resolves.toMatchObject({ status: 'answered', attention: 'answered', answerDelivery: 'queued', answers });
    const inbox = await database.query('SELECT message_id FROM agent_inbox_messages WHERE message_id=$1 AND delivered_at IS NULL', [`decision-answer:${ id }`]);
    expect(inbox).toHaveLength(1);
    await expect(repository.queueLateAnswer({ ...record, answeredBy: { kind: 'human' } }, answers, 'retry three')).resolves.toBeUndefined();
  });

  it('recovers only answered routed questions whose mailbox delivery was never queued', async() => {
    // risk: user communication — startup recovery must target the exact crash window and leave already-queued answers alone.
    const id = 'routed-answer-recovery';
    const record: DecisionRecord = {
      id, conversationId: 'recovery-asker', channel: 'chat', title: 'Which?', kind: 'question', status: 'answered', attention: 'answered',
      createdAt: 1, expiresAt: 10, answeredBy: { kind: 'human' }, answers: [{ question: 'Which?', selected: ['A'] }],
      route: { authority: 'any', holderIndex: 0, holderSince: 1, chain: [
        { threadId: 'parent', channel: 'chat', agentId: 'manager', kind: 'agent' },
        { threadId: 'root', channel: 'chat', agentId: 'human', kind: 'human' },
      ], history: [] },
    };
    await database.query('INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)',
      [id, 'answer-recovery-session', 'answered', JSON.stringify(record)]);

    await expect(repository.answeredRoutedQuestionsWithoutDelivery()).resolves.toEqual([expect.objectContaining({ id })]);
    await database.query("UPDATE human_decisions SET record=jsonb_set(record,'{answerDelivery}','\"queued\"') WHERE id=$1", [id]);
    await expect(repository.answeredRoutedQuestionsWithoutDelivery()).resolves.toEqual([]);
  });

  it('returns only settled descendant history in stable order and preserves Files publish behavior', async() => {
    // risk: data accuracy — root history must use exact ancestry, omit live actions and Files-publish records, and preserve settled outcomes.
    const prefix = `descendant-history-${randomUUID()}`;
    const now = Date.now();
    const makeRecord = (suffix: string, input: Partial<DecisionRecord> & Pick<DecisionRecord, 'conversationId' | 'kind' | 'status' | 'createdAt'>): DecisionRecord => ({
      id: `${prefix}-${suffix}`, channel: 'worker', title: suffix, expiresAt: now + 60_000,
      relatedConversationIds: ['child-thread', 'root-history-thread'],
      ...input,
    } as DecisionRecord);
    const records = [
      makeRecord('latest-settled', { conversationId: 'child-thread', kind: 'approval', status: 'approved', attention: 'answered', createdAt: 30 }),
      makeRecord('dismissed-question', { conversationId: 'child-thread', kind: 'question', status: 'pending', attention: 'dismissed', createdAt: 25,
        questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] }),
      makeRecord('task-true-question', { conversationId: 'child-thread', kind: 'question', status: 'answered', attention: 'answered', createdAt: 22,
        questions: [{ question: 'Finish sign-in?', task: true, command: 'example --sign-in', options: [{ label: 'Done' }] }],
        answers: [{ question: 'Finish sign-in?', selected: ['Done'] }] }),
      makeRecord('expired-approval', { conversationId: 'child-thread', kind: 'approval', status: 'pending', attention: 'active', createdAt: 20, expiresAt: now - 1 }),
      makeRecord('answered-question', { conversationId: 'child-thread', kind: 'question', status: 'answered', attention: 'answered', createdAt: 15,
        questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] }),
      makeRecord('active-approval', { conversationId: 'child-thread', kind: 'approval', status: 'pending', attention: 'active', createdAt: 100 }),
      makeRecord('active-question', { conversationId: 'child-thread', kind: 'question', status: 'pending', attention: 'active', createdAt: 90,
        questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] }),
      makeRecord('root-owned', { conversationId: 'root-history-thread', kind: 'approval', status: 'approved', createdAt: 40 }),
      makeRecord('unrelated', { conversationId: 'other-child', relatedConversationIds: ['other-child', 'other-root'], kind: 'approval', status: 'approved', createdAt: 80 }),
      makeRecord('files-publish', { conversationId: 'child-thread', kind: 'approval', status: 'approved', createdAt: 70,
        payload: { filesPublishRequestId: 'files-request' } }),
    ];
    const ids = records.map(record => record.id);

    try {
      for (const record of records) {
        await database.query('INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)',
          [record.id, prefix, record.status, JSON.stringify(record)]);
      }

      const history = await repository.listDescendantTranscriptHistory('root-history-thread');
      expect(history.map(record => record.id)).toEqual([
        `${prefix}-latest-settled`, `${prefix}-dismissed-question`, `${prefix}-task-true-question`, `${prefix}-expired-approval`, `${prefix}-answered-question`,
      ]);
      expect(history.find(record => record.id === `${prefix}-task-true-question`)?.questions?.[0].task).toBe(true);
      const unrelatedRoot = await repository.listDescendantTranscriptHistory('other-root');
      expect(unrelatedRoot.map(record => record.id)).not.toContain(`${prefix}-task-true-question`);
    } finally {
      await database.query('DELETE FROM human_decisions WHERE id=ANY($1::text[])', [ids]);
    }
  });
});

// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { expect, it, vi } from 'vitest';

import { AgentTranscriptQueryRepository } from '@pkg/agent/database/models/AgentTranscriptQueryRepository';

// Story: Agent transcript lines stay readable within a short bound even when slow-backend ingestion is paused
// Asked: 2026-12-23 · Source: slow-backend follow-ups epic, PR #4492 test brief
// Catches: a best-effort read barrier throwing or blocking instead of returning already committed history
it('returns committed single-thread history when the best-effort ingest barrier times out', async() => {
  const flushThreadForRead = vi.fn(async() => false);
  const database = {
    withStatementTimeout: async(_ms: number, callback: () => Promise<unknown>) => callback(),
    query: vi.fn(async() => [{
      id: '1', thread_id: 'thread-paused', event_type: 'message', role: 'assistant',
      event_at: '2026-12-23T00:00:00.000Z', agent_id: null, job_id: null, task_index: null,
      raw_event: { type: 'message', role: 'assistant', content: 'already committed' },
    }]),
  };
  const repository = new AgentTranscriptQueryRepository(database as never, undefined, {
    flushThreadForRead,
    flushAllForRead: vi.fn(async() => false),
  });

  await expect(repository.listThreadEvents('thread-paused')).resolves.toMatchObject([
    { threadId: 'thread-paused', event: { content: 'already committed' } },
  ]);
  expect(flushThreadForRead).toHaveBeenCalledWith('thread-paused');
});

// risk: search correctness/performance — prompt search must use matching same-thread snapshots only for CLI prompt-direction rows.
it('searches referenced CLI prompt snapshots without matching stdout or another thread', async() => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE agent_transcript_messages (
        id bigserial PRIMARY KEY,
        thread_id text NOT NULL,
        event_type text,
        role text,
        event_at timestamptz,
        ingested_at timestamptz NOT NULL DEFAULT now(),
        agent_id text,
        job_id text,
        task_index integer,
        raw_event jsonb
      )
    `);
    const add = async(threadId: string, eventType: string, rawEvent: Record<string, unknown>) => {
      const rows = await db.query<{ id: string }>(`
        INSERT INTO agent_transcript_messages (thread_id, event_type, raw_event)
        VALUES ($1, $2, $3::jsonb)
        RETURNING id::text AS id
      `, [threadId, eventType, JSON.stringify(rawEvent)]);
      return rows.rows[0].id;
    };
    const promptSnapshotId = await add('thread-a', 'prompt_snapshot', {
      type: 'prompt_snapshot', snapshotId: 'prompt-snapshot', snapshotSource: 'cli_event_prompt',
      snapshotField: 'prompt', payload: { prompt: 'needle in the stored prompt' },
    });
    const systemSnapshotId = await add('thread-a', 'prompt_snapshot', {
      type: 'prompt_snapshot', snapshotId: 'system-snapshot', snapshotSource: 'cli_event_prompt',
      snapshotField: 'system_prompt', payload: { system_prompt: 'needle in the stored system prompt' },
    });
    const promptRefId = await add('thread-a', 'cli_event', {
      type: 'cli_event', direction: 'prompt', promptRef: 'prompt-snapshot',
      promptFieldRefs: { prompt: 'prompt-snapshot' }, event: { type: 'prompt', sequence: 1 },
    });
    const fieldRefId = await add('thread-a', 'cli_event', {
      type: 'cli_event', direction: 'prompt',
      promptFieldRefs: { system_prompt: 'system-snapshot' }, event: { type: 'prompt', sequence: 2 },
    });
    const stdoutId = await add('thread-a', 'cli_event', {
      type: 'cli_event', direction: 'stdout', promptRef: 'prompt-snapshot', event: { type: 'stdout', data: 'quiet' },
    });
    const crossThreadId = await add('thread-b', 'cli_event', {
      type: 'cli_event', direction: 'prompt', promptRef: 'prompt-snapshot', event: { type: 'prompt', sequence: 3 },
    });

    const database = {
      query: async<T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> =>
        (await db.query<T>(sql, params)).rows,
      withStatementTimeout: async(_timeoutMs: number, callback: () => Promise<unknown>) => callback(),
    };
    const repository = new AgentTranscriptQueryRepository(database as never);
    const results = await repository.searchEvents({ keyword: 'needle' });

    expect(results.map(row => row.id).sort()).toEqual([promptRefId, fieldRefId].sort());
    expect(results.find(row => row.id === promptRefId)?.event).toMatchObject({
      event: { type: 'prompt', sequence: 1, prompt: 'needle in the stored prompt' },
    });
    expect(results.find(row => row.id === fieldRefId)?.event).toMatchObject({
      event: { type: 'prompt', sequence: 2, system_prompt: 'needle in the stored system prompt' },
    });
    expect(results.map(row => row.id)).not.toContain(promptSnapshotId);
    expect(results.map(row => row.id)).not.toContain(systemSnapshotId);
    expect(results.map(row => row.id)).not.toContain(stdoutId);
    expect(results.map(row => row.id)).not.toContain(crossThreadId);
  } finally {
    await db.close();
  }
});

// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later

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

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import { TranscriptReadRepository } from '@pkg/agent/app/Repositories/TranscriptReadRepository';
import { TranscriptReadService } from '@pkg/agent/app/Services/TranscriptReadService';
import { AgentAwarenessPolicy } from '@pkg/agent/services/AgentAwarenessPolicy';
import { up as createAgentTranscriptTables } from '@pkg/agent/database/migrations/0183_agent_transcript_messages';
import { up as boundAgentTranscriptStorage } from '@pkg/agent/database/migrations/0187_bound_agent_transcript_storage';
import { ReadTranscriptWorker } from '@pkg/agent/tools/agents/read_transcript';
import { agentToolManifests } from '@pkg/agent/tools/agents/manifests';
import { ToolRegistry } from '@pkg/agent/tools/registry';

type TranscriptFixture = {
  database: PGlite;
  tool: ReadTranscriptWorker;
};

const databases: PGlite[] = [];

async function fixture(): Promise<TranscriptFixture> {
  const database = new PGlite();
  databases.push(database);
  await database.exec(createAgentTranscriptTables);
  await database.exec(boundAgentTranscriptStorage);
  const client = {
    query: async<T = unknown>(sql: string, params: unknown[] = []) => (await database.query<T>(sql, params as never)).rows,
  };
  const repository = new TranscriptReadRepository(client as never);
  const tool = new ReadTranscriptWorker(new TranscriptReadService(repository));
  tool.schemaDef = agentToolManifests.find(manifest => manifest.name === 'read_transcript')!.schemaDef;
  tool.name = 'read_transcript';
  return { database, tool };
}

afterEach(async() => {
  await Promise.all(databases.splice(0).map(database => database.close()));
});

type TranscriptInsert = {
  threadId: string;
  jobId: string | null;
  taskIndex: number | null;
  eventType?: string;
  role?: string;
  rawEvent: unknown;
  rawLine?: string | null;
  createdAt?: string;
};

async function insertRow(database: PGlite, input: TranscriptInsert): Promise<string> {
  const rows = await database.query<{ id: string }>(`
    INSERT INTO agent_transcript_messages (
      thread_id, file_identity, source_offset, line_sha256, event_type, role,
      job_id, task_index, raw_event, raw_line, ingested_at
    ) VALUES ($1, 'fixture:1', (SELECT COALESCE(MAX(source_offset) + 1, 0) FROM agent_transcript_messages WHERE thread_id = $1), $9, $2, $3, $4, $5, $6::jsonb, $7, $8::timestamptz)
    RETURNING id::text AS id
  `, [input.threadId, input.eventType ?? 'message', input.role ?? 'assistant', input.jobId, input.taskIndex,
    JSON.stringify(input.rawEvent), input.rawLine === null ? null : Buffer.from(input.rawLine ?? JSON.stringify(input.rawEvent), 'utf8').toString('base64'),
    input.createdAt ?? '2026-12-09T00:00:00.000Z', createHash('sha256').update(input.rawLine ?? JSON.stringify(input.rawEvent)).digest('hex')]);
  return rows.rows[0].id;
}

async function read(tool: ReadTranscriptWorker, input: Record<string, unknown>): Promise<any> {
  const worker = tool as any;
  const response = await worker._validatedCall(worker.parseInput(input));
  expect(response.successBoolean, response.responseString).toBe(true);
  return JSON.parse(String(response.responseString));
}

describe('agents/read_transcript', () => {
  // risk: audit completeness — a running worker transcript must remain available in ascending row order with original JSONL fidelity.
  it('reads a running job in order and decodes raw_line without redaction', async() => {
    const { database, tool } = await fixture();
    const lines = [
      '{"type":"message","role":"user","content":"work"}',
      '{"type":"tool_call","name":"shell","arguments":{"command":"printf \"hi\""}}',
      '{"type":"tool_result","content":"café ✓"}',
    ];
    const ids = [] as string[];
    for (const [index, rawLine] of lines.entries()) {
      ids.push(await insertRow(database, {
        threadId: 'running-thread', jobId: 'running-job', taskIndex: 0,
        eventType: index === 1 ? 'tool_call' : index === 2 ? 'tool_result' : 'message',
        role: index === 0 ? 'user' : 'assistant', rawEvent: { content: rawLine }, rawLine,
      }));
    }

    const page = await read(tool, { jobId: 'running-job' });
    expect(page.rows.map((row: any) => row.id)).toEqual(ids);
    expect(page.rows.map((row: any) => row.eventType)).toEqual(['message', 'tool_call', 'tool_result']);
    expect(page.rows.map((row: any) => row.role)).toEqual(['user', 'assistant', 'assistant']);
    expect(page.rows.map((row: any) => row.rawLine)).toEqual(lines);
    expect(page.rows[2].rawEvent).toEqual({ content: lines[2] });
    expect(page.rows[2].createdAt).toContain('2026-12-09');
    expect(page.done).toBe(true);
    expect(page.nextAfterId).toBe(ids[2]);
  });

  // risk: audit pagination — subsequent pages must neither repeat nor skip rows, and done must reflect currently available rows.
  it('pages by afterId and reports when the current result set is exhausted', async() => {
    const { database, tool } = await fixture();
    const ids = [] as string[];
    for (const content of ['first', 'second', 'third']) {
      ids.push(await insertRow(database, {
        threadId: 'page-thread', jobId: 'page-job', taskIndex: 0,
        rawEvent: { content }, rawLine: JSON.stringify({ content }),
      }));
    }

    const first = await read(tool, { jobId: 'page-job', limit: 2 });
    expect(first.rows.map((row: any) => row.id)).toEqual(ids.slice(0, 2));
    expect(first.nextAfterId).toBe(ids[1]);
    expect(first.done).toBe(false);

    const second = await read(tool, { jobId: 'page-job', afterId: first.nextAfterId, limit: 2 });
    expect(second.rows.map((row: any) => row.id)).toEqual([ids[2]]);
    expect(second.nextAfterId).toBe(ids[2]);
    expect(second.done).toBe(true);
  });

  // risk: audit retention — reading a stopped or finished worker must not depend on a live job runtime.
  it('reads persisted rows for finished jobs and defaults taskIndex to zero', async() => {
    const { database, tool } = await fixture();
    const expectedId = await insertRow(database, {
      threadId: 'finished-thread', jobId: 'finished-job', taskIndex: 0,
      rawEvent: { status: 'stopped', content: 'last checkpoint' },
      rawLine: '{"status":"stopped","content":"last checkpoint"}',
    });

    const page = await read(tool, { jobId: 'finished-job' });
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]).toMatchObject({ id: expectedId, jobId: 'finished-job', taskIndex: 0, rawLine: '{"status":"stopped","content":"last checkpoint"}' });
  });

  // risk: audit compatibility — new parsed rows without raw_line remain semantically readable through their stored JSONB event.
  it('reconstructs a semantically equivalent reader line for compact parsed rows without a raw_line copy', async() => {
    const { database, tool } = await fixture();
    const rawEvent = { type: 'message', role: 'assistant', content: 'stored once' };
    const id = await insertRow(database, {
      threadId: 'compact-thread', jobId: 'compact-job', taskIndex: 0, rawEvent, rawLine: null,
    });

    const page = await read(tool, { jobId: 'compact-job' });
    expect(page.rows).toMatchObject([{ id, rawEvent }]);
    expect(JSON.parse(page.rows[0].rawLine)).toEqual(rawEvent);
  });

  // risk: worker attribution — explicit threadId lookup must return only that thread's transcript.
  it('reads by threadId and gives it precedence over jobId', async() => {
    const { database, tool } = await fixture();
    await insertRow(database, { threadId: 'other-thread', jobId: 'same-job', taskIndex: 0, rawEvent: { content: 'wrong' }, rawLine: 'wrong' });
    const expectedId = await insertRow(database, { threadId: 'target-thread', jobId: 'same-job', taskIndex: 0, rawEvent: { content: 'right' }, rawLine: 'right' });

    const page = await read(tool, { threadId: 'target-thread', jobId: 'same-job' });
    expect(page.rows.map((row: any) => row.id)).toEqual([expectedId]);
    expect(page.rows[0].rawLine).toBe('right');
  });

  // risk: safe query construction — invalid selectors/cursors/limits must return errors, not widen a transcript query.
  it('rejects missing selectors, invalid task indexes, cursors, and limits', async() => {
    const { tool } = await fixture();
    for (const input of [{}, { jobId: 'job', taskIndex: -1 }, { jobId: 'job', afterId: 'not-an-id' }, { jobId: 'job', limit: 0 }]) {
      const worker = tool as any;
      await expect(worker._validatedCall(worker.parseInput(input))).rejects.toThrow();
    }
  });

  // risk: tool availability — transcript reads must not inherit the agent-network visibility gate.
  it('keeps the reader available when agent awareness is disabled', () => {
    const policy = new AgentAwarenessPolicy();
    expect(policy.filterToolNames(['agents_read_transcript'], { agent_awareness: false })).toEqual(['agents_read_transcript']);
  });

  // risk: operability — the read path must appear in the registered agent tool catalog.
  it('registers the reader in the agents tool category', async() => {
    const registry = new ToolRegistry();
    registry.registerManifests(agentToolManifests.filter(manifest => manifest.name === 'read_transcript'));
    const tool = await registry.createToolForCategory('agents', 'read_transcript');
    expect(tool).toBeInstanceOf(ReadTranscriptWorker);
    expect((tool as any).parseInput({ jobId: 'job' })).toMatchObject({ jobId: 'job', limit: 200 });
  });

  // Story: read_transcript returns full prompt fields even when a requested page starts after the snapshot row, without crossing thread boundaries.
  // Asked: 2026-12-23 · Source: slow-backend follow-ups / transcript ingest reduction brief, S2, S3, S4
  // Catches: paginated reads exposing promptRef stubs, resolving from another thread, or replacing the reference row's own metadata.
  it('hydrates a prompt reference whose snapshot is before the page and scopes lookup to its thread', async() => {
    const { database, tool } = await fixture();
    const snapshotId = 'ps_cli_shared_hash';
    const snapshot = { type: 'prompt_snapshot', snapshotId, snapshotSource: 'cli_event_prompt', payload: { stdin: 'thread A stdin', prompt: 'thread A prompt', system_prompt: 'thread A system' } };
    const snapshotIdRow = await insertRow(database, { threadId: 'thread-a', jobId: 'job-a', taskIndex: 0, eventType: 'prompt_snapshot', rawEvent: snapshot });
    await insertRow(database, { threadId: 'thread-b', jobId: 'job-b', taskIndex: 0, eventType: 'prompt_snapshot', rawEvent: { ...snapshot, payload: { stdin: 'wrong thread stdin', prompt: 'wrong', system_prompt: 'wrong' } } });
    const referenceId = await insertRow(database, {
      threadId: 'thread-a', jobId: 'job-a', taskIndex: 0, eventType: 'cli_event',
      rawEvent: { ts: '2026-12-23T10:01:00Z', type: 'cli_event', agent: 'codex', model: 'model-b', promptRef: snapshotId, promptBase: 'snapshot', event: { type: 'prompt', sequence: 7 } },
    });
    const page = await read(tool, { threadId: 'thread-a', afterId: snapshotIdRow, limit: 1 });
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]).toMatchObject({ id: referenceId, threadId: 'thread-a' });
    expect(page.rows[0].rawEvent).toEqual({
      ts: '2026-12-23T10:01:00Z', type: 'cli_event', agent: 'codex', model: 'model-b',
      event: { type: 'prompt', sequence: 7, stdin: 'thread A stdin', prompt: 'thread A prompt', system_prompt: 'thread A system' },
    });
  });

});

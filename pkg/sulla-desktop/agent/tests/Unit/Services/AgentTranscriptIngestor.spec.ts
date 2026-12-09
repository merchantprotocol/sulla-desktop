// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { appendFile, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import type {
  AgentTranscriptCursor,
  AgentTranscriptJobTask,
  AgentTranscriptMessageInput,
  AgentTranscriptRepositoryPort,
} from '@pkg/agent/database/models/AgentTranscriptRepository';
import { AgentTranscriptFileReader } from '@pkg/agent/services/AgentTranscriptFileReader';
import { AgentTranscriptBackfillService } from '@pkg/agent/services/AgentTranscriptBackfillService';
import { AgentTranscriptIngestor, RepositoryTranscriptJobTaskLookup } from '@pkg/agent/services/AgentTranscriptIngestor';
import { AgentTranscriptWakeupQueue } from '@pkg/agent/services/AgentTranscriptWakeupQueue';
import { WalletProvenanceFilter } from '@pkg/agent/services/WalletProvenanceFilter';

class InMemoryTranscriptRepository implements AgentTranscriptRepositoryPort {
  readonly rows: AgentTranscriptMessageInput[] = [];
  cursor: AgentTranscriptCursor | null = null;
  jobTask: AgentTranscriptJobTask | null = null;
  failNextAppend = false;

  async getCursor(): Promise<AgentTranscriptCursor | null> {
    return this.cursor ? { ...this.cursor } : null;
  }

  async getJobTask(): Promise<AgentTranscriptJobTask | null> {
    return this.jobTask;
  }

  async getLatestAgentId(): Promise<string | null> {
    return [...this.rows].reverse().find(row => row.agent_id)?.agent_id ?? null;
  }

  async appendBatch(input: Parameters<AgentTranscriptRepositoryPort['appendBatch']>[0]): Promise<number> {
    if (this.failNextAppend) {
      this.failNextAppend = false;
      throw new Error('synthetic database outage');
    }
    const knownOffsets = new Set(this.rows.map(row => row.source_offset));
    const accepted = input.messages.filter(row => !knownOffsets.has(row.source_offset));
    this.rows.push(...accepted);
    this.cursor = {
      thread_id: input.threadId,
      log_file: input.logFile,
      file_identity: input.fileIdentity,
      byte_offset: input.forceReset ? input.nextOffset : Math.max(this.cursor?.byte_offset ?? 0, input.nextOffset),
      skipped_wallet: (this.cursor?.skipped_wallet ?? 0) + input.skippedWallet,
      last_error: null,
    };
    return accepted.length;
  }

  async recordError(): Promise<void> {}
  async listByThreadId(): Promise<Record<string, unknown>[]> {
    return [...this.rows].sort((a, b) => a.source_offset - b.source_offset) as unknown as Record<string, unknown>[];
  }
  async listByJobTask(): Promise<Record<string, unknown>[]> { return [] }
}

const temporaryPaths: string[] = [];
afterEach(async() => {
  await Promise.all(temporaryPaths.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function fixture(): Promise<{ directory: string; logFile: string; repo: InMemoryTranscriptRepository; ingestor: AgentTranscriptIngestor }> {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-transcript-ingestor-'));
  temporaryPaths.push(directory);
  const logFile = path.join(directory, 'conv_thread-1.jsonl');
  const repo = new InMemoryTranscriptRepository();
  const logger = { warn: vi.fn(), error: vi.fn() };
  const lookup = new RepositoryTranscriptJobTaskLookup(repo);
  const ingestor = new AgentTranscriptIngestor(
    repo,
    new AgentTranscriptFileReader(),
    lookup,
    new WalletProvenanceFilter(),
    logger,
    { now: () => new Date('2026-12-08T12:00:00.000Z') },
  );
  return { directory, logFile, repo, ingestor };
}

// risk: data loss — retrying the same JSONL outbox must never duplicate transcript rows.
it('re-ingests idempotently and stores rows in byte-offset order', async() => {
  const { logFile, repo, ingestor } = await fixture();
  const first = JSON.stringify({ ts: '2026-12-08T12:00:00.000Z', type: 'message', role: 'user', content: 'café' });
  const second = JSON.stringify({ ts: '2026-12-08T12:00:01.000Z', type: 'message', role: 'assistant', content: 'done' });
  await writeFile(logFile, `${ first }\n${ second }\n`, 'utf8');

  const firstPass = await ingestor.drainThread('thread-1', logFile);
  const secondPass = await ingestor.drainThread('thread-1', logFile);

  expect(firstPass.inserted).toBe(2);
  expect(secondPass.inserted).toBe(0);
  expect(repo.rows.map(row => row.source_offset)).toEqual([0, Buffer.byteLength(`${ first }\n`, 'utf8')]);
  expect(repo.cursor?.byte_offset).toBe(Buffer.byteLength(`${ first }\n${ second }\n`, 'utf8'));
});

// risk: audit completeness — a JSONL line spanning multiple file reads must retain its exact event payload.
it('preserves transcript records that cross the bounded file-reader chunk boundary', async() => {
  const { logFile, repo, ingestor } = await fixture();
  const largeContent = 'x'.repeat(70 * 1024);
  const largeLine = JSON.stringify({ type: 'message', content: largeContent });
  const finalLine = JSON.stringify({ type: 'message', content: 'after-large-line' });
  await writeFile(logFile, `${ largeLine }\n${ finalLine }\n`, 'utf8');

  await ingestor.drainThread('thread-1', logFile);
  expect(repo.rows).toHaveLength(2);
  expect((repo.rows[0].raw_event as { content: string }).content).toBe(largeContent);
  expect(repo.rows[1].source_offset).toBe(Buffer.byteLength(`${ largeLine }\n`, 'utf8'));
});

// risk: data loss — a partial final append must remain unconsumed until its newline arrives.
it('leaves a partial trailing line for the next pass', async() => {
  const { logFile, repo, ingestor } = await fixture();
  const first = JSON.stringify({ type: 'message', role: 'user', content: 'first' });
  const partial = '{"type":"message","role":"assistant"';
  await writeFile(logFile, `${ first }\n${ partial }`, 'utf8');

  await ingestor.drainThread('thread-1', logFile);
  expect(repo.rows).toHaveLength(1);
  expect(repo.cursor?.byte_offset).toBe(Buffer.byteLength(`${ first }\n`, 'utf8'));

  await appendFile(logFile, ',"content":"second"}\n', 'utf8');
  await ingestor.drainThread('thread-1', logFile);
  expect(repo.rows).toHaveLength(2);
  expect(repo.rows[1].raw_event).toMatchObject({ role: 'assistant', content: 'second' });
});

// risk: audit completeness — malformed complete lines are retained verbatim instead of skipped.
it('stores malformed complete lines as raw_line records', async() => {
  const { logFile, repo, ingestor } = await fixture();
  await writeFile(logFile, 'not-json\n{"type":"message","role":"user"}\n', 'utf8');

  const result = await ingestor.drainThread('thread-1', logFile);
  expect(result.malformed).toBe(1);
  expect(repo.rows[0]).toMatchObject({ event_type: 'malformed', raw_event: { raw_line: 'not-json' } });
  expect(repo.rows[1].event_type).toBe('message');
});

// risk: data loss — a failed insert must not commit a cursor past unpersisted lines.
it('does not advance the cursor when the transactional batch insert fails', async() => {
  const { logFile, repo, ingestor } = await fixture();
  await writeFile(logFile, `${ JSON.stringify({ type: 'message', content: 'retry' }) }\n`, 'utf8');
  repo.failNextAppend = true;

  await expect(ingestor.drainThread('thread-1', logFile)).rejects.toThrow('synthetic database outage');
  expect(repo.rows).toHaveLength(0);
  expect(repo.cursor).toBeNull();

  await ingestor.drainThread('thread-1', logFile);
  expect(repo.rows).toHaveLength(1);
  expect(repo.cursor?.byte_offset).toBeGreaterThan(0);
});

// risk: audit attribution — worker messages must retain task identity and source model metadata.
it('enriches transcript rows with job/task, graph agent, model and provider', async() => {
  const { logFile, repo, ingestor } = await fixture();
  repo.jobTask = { job_id: 'job-1', task_index: 3, agent_id: 'agent-task' };
  const records = [
    { type: 'graph_started', agentId: 'agent-graph' },
    { type: 'message', role: 'assistant', content: 'after graph start' },
    { type: 'llm_call', model: 'model-1', provider: 'provider-1' },
    { type: 'cli_event', model: 'cli-model', provider: 'cli-provider' },
  ];
  await writeFile(logFile, `${ records.map(record => JSON.stringify(record)).join('\n') }\n`, 'utf8');

  await ingestor.drainThread('thread-1', logFile);
  expect(repo.rows.map(row => [row.job_id, row.task_index])).toEqual([
    ['job-1', 3], ['job-1', 3], ['job-1', 3], ['job-1', 3],
  ]);
  expect(repo.rows[0].agent_id).toBe('agent-graph');
  expect(repo.rows[1].agent_id).toBe('agent-graph');
  expect(repo.rows[2]).toMatchObject({ model: 'model-1', provider: 'provider-1' });
  expect(repo.rows[3]).toMatchObject({ model: 'cli-model', provider: 'cli-provider' });
});

// risk: crypto-wallet confidentiality — wallet-app tool calls and their embedded result never enter the transcript table.
it('skips only tool calls targeting the local wallet origin and counts them without content', async() => {
  const { logFile, repo, ingestor } = await fixture();
  const walletCall = { type: 'tool_call', toolName: 'fetch', args: { url: 'http://localhost:4777/api' }, result: 'wallet-result' };
  const normalCall = { type: 'tool_call', toolName: 'fetch', args: { url: 'https://example.test/' }, result: 'normal-result' };
  await writeFile(logFile, `${ JSON.stringify(walletCall) }\n${ JSON.stringify(normalCall) }\n`, 'utf8');

  const result = await ingestor.drainThread('thread-1', logFile);
  expect(result.skippedWallet).toBe(1);
  expect(repo.cursor?.skipped_wallet).toBe(1);
  expect(repo.rows).toHaveLength(1);
  expect(JSON.stringify(repo.rows)).not.toContain('wallet-result');
});

// risk: audit completeness — the 30-day CLI backfill must include recent files, exclude stale files, and stay idempotent.
it('backfills recent JSONL files through the same idempotent ingestor', async() => {
  const { directory, logFile, repo, ingestor } = await fixture();
  await writeFile(logFile, `${ JSON.stringify({ type: 'message', content: 'recent' }) }\n`, 'utf8');
  const staleFile = path.join(directory, 'conv_stale-thread.jsonl');
  await writeFile(staleFile, `${ JSON.stringify({ type: 'message', content: 'stale' }) }\n`, 'utf8');
  const staleDate = new Date('2026-10-01T00:00:00.000Z');
  await utimes(staleFile, staleDate, staleDate);
  const backfill = new AgentTranscriptBackfillService(
    directory,
    ingestor,
    { warn: vi.fn(), error: vi.fn() },
    { now: () => new Date('2026-12-08T12:00:00.000Z') },
  );

  const firstPass = await backfill.backfill();
  const secondPass = await backfill.backfill();
  expect(firstPass).toMatchObject({ files: 1, lines: 1, inserted: 1, errors: 0 });
  expect(secondPass).toMatchObject({ files: 1, lines: 0, inserted: 0, errors: 0 });
  expect(repo.rows).toHaveLength(1);
});

// risk: agent availability — enqueue and the agent turn remain non-blocking when Postgres rejects the first batch.
it('never throws from notify when the downstream database writer is down', async() => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-transcript-db-down-'));
  temporaryPaths.push(directory);
  const logFile = path.join(directory, 'conv_thread-1.jsonl');
  await writeFile(logFile, `${ JSON.stringify({ type: 'message', content: 'retry' }) }\n`, 'utf8');
  const repository = new InMemoryTranscriptRepository();
  repository.failNextAppend = true;
  const logger = { warn: vi.fn(), error: vi.fn() };
  const ingestor = new AgentTranscriptIngestor(
    repository,
    new AgentTranscriptFileReader(),
    new RepositoryTranscriptJobTaskLookup(repository),
    new WalletProvenanceFilter(),
    logger,
    { now: () => new Date() },
  );
  const queue = new AgentTranscriptWakeupQueue(ingestor, logger, { debounceMs: 0 });

  try {
    expect(() => queue.notify('thread-1', logFile)).not.toThrow();
    await vi.waitFor(() => expect(logger.error).toHaveBeenCalled());
  } finally {
    queue.dispose();
  }
});

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import {
  AgentTranscriptStorageCapacityError,
  type AgentTranscriptCursor,
  type AgentTranscriptJobTask,
  type AgentTranscriptMessageInput,
  type AgentTranscriptRepositoryPort,
} from '@pkg/agent/database/models/AgentTranscriptRepository';
import { AgentTranscriptFileReader } from '@pkg/agent/services/AgentTranscriptFileReader';
import { AgentTranscriptDiskSpaceGuard, type TranscriptFreeSpaceProbe } from '@pkg/agent/services/AgentTranscriptDiskSpaceGuard';
import { AgentTranscriptPayloadSanitizer } from '@pkg/agent/services/AgentTranscriptPayloadSanitizer';
import { AgentTranscriptStoragePolicy } from '@pkg/agent/services/AgentTranscriptStoragePolicy';
import { AgentTranscriptBackfillService } from '@pkg/agent/services/AgentTranscriptBackfillService';
import { AgentTranscriptIngestor, RepositoryTranscriptJobTaskLookup } from '@pkg/agent/services/AgentTranscriptIngestor';
import { AgentTranscriptWakeupQueue } from '@pkg/agent/services/AgentTranscriptWakeupQueue';
import { WalletProvenanceFilter } from '@pkg/agent/services/WalletProvenanceFilter';

class InMemoryTranscriptRepository implements AgentTranscriptRepositoryPort {
  readonly rows: AgentTranscriptMessageInput[] = [];
  cursor: AgentTranscriptCursor | null = null;
  jobTask: AgentTranscriptJobTask | null = null;
  failNextAppend = false;
  capacityExceeded = false;
  appendCalls = 0;
  conversationLogFiles: Array<{ thread_id: string; log_file: string }> = [];

  async getCursor(): Promise<AgentTranscriptCursor | null> {
    return this.cursor ? { ...this.cursor, wallet_call_ids: [...this.cursor.wallet_call_ids] } : null;
  }

  async initializeCursor(threadId: string, logFile: string, fileIdentity: string): Promise<void> {
    if (this.cursor) return;
    this.cursor = {
      thread_id: threadId, log_file: logFile, file_identity: fileIdentity,
      byte_offset: 0, skipped_wallet: 0, wallet_call_ids: [], last_error: null,
    };
  }

  async listCursors(): Promise<AgentTranscriptCursor[]> {
    return this.cursor ? [{ ...this.cursor, wallet_call_ids: [...this.cursor.wallet_call_ids] }] : [];
  }

  async listConversationLogFiles(): Promise<Array<{ thread_id: string; log_file: string }>> {
    return this.conversationLogFiles;
  }

  async getJobTask(): Promise<AgentTranscriptJobTask | null> {
    return this.jobTask;
  }

  async getLatestAgentId(): Promise<string | null> {
    return [...this.rows].reverse().find(row => row.agent_id)?.agent_id ?? null;
  }

  async getStorageStats(): Promise<{ liveBytes: number; tableBytes: number; rowCount: number }> {
    return { liveBytes: this.rows.length * 512, tableBytes: this.rows.length * 512, rowCount: this.rows.length };
  }

  async pruneOldest(): Promise<{ deletedRows: number; deletedBytes: number }> {
    return { deletedRows: 0, deletedBytes: 0 };
  }

  async appendBatch(input: Parameters<AgentTranscriptRepositoryPort['appendBatch']>[0]): Promise<number> {
    this.appendCalls += 1;
    if (this.failNextAppend) {
      this.failNextAppend = false;
      throw new Error('synthetic database outage');
    }
    if (this.capacityExceeded) throw new AgentTranscriptStorageCapacityError();
    if (input.jobTask) {
      for (const row of this.rows) {
        if (row.thread_id === input.threadId && row.job_id === null) {
          row.job_id = input.jobTask.job_id;
          row.task_index = input.jobTask.task_index;
          row.agent_id ??= input.jobTask.agent_id;
        }
      }
    }
    const knownLines = new Set(this.rows.map(row => `${ row.thread_id }:${ row.line_sha256 }`));
    const accepted: AgentTranscriptMessageInput[] = [];
    for (const row of input.messages) {
      const key = `${ row.thread_id }:${ row.line_sha256 }`;
      if (knownLines.has(key)) continue;
      knownLines.add(key);
      accepted.push(row);
    }
    this.rows.push(...accepted);
    this.cursor = {
      thread_id: input.threadId,
      log_file: input.logFile,
      file_identity: input.fileIdentity,
      byte_offset: input.forceReset ? input.nextOffset : Math.max(this.cursor?.byte_offset ?? 0, input.nextOffset),
      skipped_wallet: (this.cursor?.skipped_wallet ?? 0) + input.skippedWallet,
      wallet_call_ids: [...input.walletCallIds],
      last_error: null,
    };
    return accepted.length;
  }

  async recordError(): Promise<void> {}
  async updateCursorLogFile(_threadId: string, logFile: string): Promise<void> {
    if (this.cursor) this.cursor.log_file = logFile;
  }
  async deleteCursor(): Promise<void> { this.cursor = null }
  async listByThreadId(): Promise<Record<string, unknown>[]> {
    return [...this.rows].sort((a, b) => a.source_offset - b.source_offset) as unknown as Record<string, unknown>[];
  }
  async listByJobTask(): Promise<Record<string, unknown>[]> { return [] }
}

class MutableTranscriptFreeSpaceProbe implements TranscriptFreeSpaceProbe {
  constructor(public freeBytes: number) {}

  async availableBytes(): Promise<number> {
    return this.freeBytes;
  }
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

// risk: agent availability — unchanged empty files must not create repeated cursor-write transactions.
it('registers an empty file once without issuing empty append batches', async() => {
  const { logFile, repo, ingestor } = await fixture();
  await writeFile(logFile, '', 'utf8');
  await ingestor.drainThread('thread-1', logFile);
  await ingestor.drainThread('thread-1', logFile);

  expect(repo.appendCalls).toBe(0);
  expect(repo.cursor?.byte_offset).toBe(0);
});

// risk: storage exhaustion — a JSONL line spanning file-reader chunks is capped before it reaches storage.
it('truncates large tool output while continuing to ingest the following line', async() => {
  const { logFile, repo, ingestor } = await fixture();
  const largeContent = 'x'.repeat(70 * 1024);
  const largeLine = JSON.stringify({ type: 'message', content: largeContent });
  const finalLine = JSON.stringify({ type: 'message', content: 'after-large-line' });
  await writeFile(logFile, `${ largeLine }\n${ finalLine }\n`, 'utf8');

  await ingestor.drainThread('thread-1', logFile);
  expect(repo.rows).toHaveLength(2);
  expect((repo.rows[0].raw_event as { content: string }).content).toBe(`[tool output truncated; original_byte_size=${ Buffer.byteLength(largeContent) }]`);
  expect(repo.rows[0].raw_line).toBeNull();
  expect(repo.rows[0].raw_event_error).toBe('payload_truncated');
  expect(repo.rows[1].source_offset).toBe(Buffer.byteLength(`${ largeLine }\n`, 'utf8'));
});

// risk: storage exhaustion — base64 image bodies are replaced and stored JSON stays below the per-line cap.
it('replaces base64 image payloads with a bounded size marker', async() => {
  const { logFile, repo, ingestor } = await fixture();
  const encodedImage = 'A'.repeat(80 * 1024);
  const image = `data:image/png;base64,${ encodedImage }`;
  await writeFile(logFile, `${ JSON.stringify({ type: 'tool_result', content: image }) }\n`, 'utf8');

  await ingestor.drainThread('thread-1', logFile);
  const storedEvent = repo.rows[0].raw_event as { content: string };
  expect(storedEvent.content).toBe(`[image omitted; original_byte_size=${ 60 * 1024 }]`);
  expect(Buffer.byteLength(JSON.stringify(storedEvent))).toBeLessThanOrEqual(32 * 1024);
  expect(repo.rows[0].raw_event_error).toBe('payload_truncated');
});

// risk: storage exhaustion — non-image base64 media data URIs must not bypass the payload cap.
it('replaces audio data URI payloads with a bounded size marker', async() => {
  const { logFile, repo, ingestor } = await fixture();
  const encodedAudio = Buffer.alloc(60 * 1024).toString('base64');
  await writeFile(logFile, `${ JSON.stringify({ type: 'tool_result', content: `data:audio/wav;base64,${ encodedAudio }` }) }\n`, 'utf8');

  await ingestor.drainThread('thread-1', logFile);

  const storedEvent = repo.rows[0].raw_event as { content: string };
  expect(storedEvent.content).toBe('[media omitted; original_byte_size=61440]');
  expect(repo.rows[0].raw_event_error).toBe('payload_truncated');
});

// risk: storage exhaustion — a long high-entropy base64 token is capped while plain text stays on the text path.
it('replaces long unbroken base64 payloads with a bounded size marker', async() => {
  const { logFile, repo, ingestor } = await fixture();
  const bytes = Buffer.alloc(64 * 1024);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = index % 251;
  const encoded = bytes.toString('base64');
  await writeFile(logFile, `${ JSON.stringify({ type: 'tool_result', content: encoded }) }\n`, 'utf8');

  await ingestor.drainThread('thread-1', logFile);

  const storedEvent = repo.rows[0].raw_event as { content: string };
  expect(storedEvent.content).toBe(`[base64 payload omitted; original_byte_size=${ Buffer.byteLength(encoded) }]`);
  expect(repo.rows[0].raw_event_error).toBe('payload_truncated');
});

// risk: storage exhaustion — oversized denormalized metadata must not bypass the per-line storage cap.
it('bounds transcript metadata columns derived from oversized event strings', async() => {
  const { logFile, repo, ingestor } = await fixture();
  await writeFile(logFile, `${ JSON.stringify({ type: 'llm_call', model: 'm', provider: 'p'.repeat(70 * 1024) }) }\n`, 'utf8');

  await ingestor.drainThread('thread-1', logFile);

  expect(repo.rows[0].provider).toBeNull();
  expect((repo.rows[0].raw_event as { provider: string }).provider).toMatch(/^\[tool output truncated; original_byte_size=/);
  expect(Buffer.byteLength(JSON.stringify(repo.rows[0].raw_event))).toBeLessThanOrEqual(32 * 1024);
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
  expect(repo.rows[0]).toMatchObject({ event_type: 'malformed', raw_event: { _transcript_storage: { malformed_json: true } } });
  expect(Buffer.from(repo.rows[0].raw_line!, 'base64').toString('utf8')).toBe('not-json');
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
  const nestedWalletCall = {
    type: 'tool_call', toolName: 'fetch', args: {},
    arguments: { params: { body: { url: 'http://127.0.0.1:4777/api' } } }, result: 'nested-wallet-result', toolCallId: 'nested-wallet-1',
  };
  const normalCall = { type: 'tool_call', toolName: 'fetch', args: { url: 'https://example.test/' }, result: 'normal-result' };
  await writeFile(logFile, `${ JSON.stringify(walletCall) }\n${ JSON.stringify(nestedWalletCall) }\n${ JSON.stringify(normalCall) }\n`, 'utf8');

  const result = await ingestor.drainThread('thread-1', logFile);
  expect(result.skippedWallet).toBe(2);
  expect(repo.cursor?.skipped_wallet).toBe(2);
  expect(repo.rows).toHaveLength(1);
  expect(JSON.stringify(repo.rows)).not.toContain('wallet-result');
  expect(JSON.stringify(repo.rows)).not.toContain('nested-wallet-result');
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
    repo,
    { warn: vi.fn(), error: vi.fn() },
    { now: () => new Date('2026-12-08T12:00:00.000Z') },
  );

  const firstPass = await backfill.backfill();
  const secondPass = await backfill.backfill();
  expect(firstPass).toMatchObject({ files: 1, lines: 1, inserted: 1, errors: 0 });
  expect(secondPass).toMatchObject({ files: 0, lines: 0, inserted: 0, errors: 0 });
  expect(repo.rows).toHaveLength(1);
});

// risk: audit attribution — a sanitized filename must resolve to its canonical conversation id from history.
it('resolves historical thread ids through conversation_history.log_file before filename fallback', async() => {
  const { directory, logFile, repo, ingestor } = await fixture();
  await writeFile(logFile, `${ JSON.stringify({ type: 'message', content: 'legacy' }) }\n`, 'utf8');
  repo.conversationLogFiles = [{ thread_id: 'thread#old+id', log_file: logFile }];
  const backfill = new AgentTranscriptBackfillService(
    directory,
    ingestor,
    repo,
    { warn: vi.fn(), error: vi.fn() },
    { now: () => new Date('2026-12-08T12:00:00.000Z') },
  );

  await backfill.backfill();
  expect(repo.rows[0].thread_id).toBe('thread#old+id');
});

// risk: data loss — pending deletion recovery keeps incomplete lines and only unlinks a fully ingested file.
it('drains complete pending files but retains incomplete pending tails', async() => {
  const { directory, repo, ingestor } = await fixture();
  const pendingDir = path.join(directory, 'transcript-pending');
  await mkdir(pendingDir, { recursive: true });
  const encodedThread = Buffer.from('thread-1', 'utf8').toString('hex');
  const completePending = path.join(pendingDir, `conv_pending-${ encodedThread }-1-1-1.jsonl`);
  await writeFile(completePending, `${ JSON.stringify({ type: 'message', content: 'pending one' }) }\n${ JSON.stringify({ type: 'message', content: 'pending two' }) }\n`, 'utf8');
  const backfill = new AgentTranscriptBackfillService(
    directory,
    ingestor,
    repo,
    { warn: vi.fn(), error: vi.fn() },
    { now: () => new Date('2026-12-08T12:00:00.000Z') },
  );

  const complete = await backfill.backfill();
  expect(complete).toMatchObject({ files: 1, lines: 2, inserted: 2, errors: 0 });
  await expect(stat(completePending)).rejects.toMatchObject({ code: 'ENOENT' });

  const incompletePending = path.join(pendingDir, `conv_pending-${ encodedThread }-1-2-2.jsonl`);
  await writeFile(incompletePending, '{"type":"message","content":"partial"', 'utf8');
  const partial = await backfill.backfill();
  expect(partial.errors).toBe(1);
  expect(await readFile(incompletePending, 'utf8')).toBe('{"type":"message","content":"partial"');
});

// risk: audit data loss — a cursor beyond a shrunken pending file must trigger a reset, not mistaken EOF cleanup.
it('re-ingests a shrunken pending generation before deleting it', async() => {
  const { directory, repo, ingestor } = await fixture();
  const pendingDir = path.join(directory, 'transcript-pending');
  await mkdir(pendingDir, { recursive: true });
  const encodedThread = Buffer.from('thread-1', 'utf8').toString('hex');
  const pendingFile = path.join(pendingDir, `conv_pending-${ encodedThread }-1-2-3.jsonl`);
  const eventLine = JSON.stringify({ type: 'message', content: 'new content after truncate' });
  await writeFile(pendingFile, `${ eventLine }\n`, 'utf8');
  const fileIdentity = (await new AgentTranscriptFileReader().inspect(pendingFile)).fileIdentity;
  repo.cursor = {
    thread_id: 'thread-1', log_file: pendingFile, file_identity: fileIdentity,
    byte_offset: 10_000, skipped_wallet: 0, wallet_call_ids: [], last_error: null,
  };
  const backfill = new AgentTranscriptBackfillService(
    directory,
    ingestor,
    repo,
    { warn: vi.fn(), error: vi.fn() },
    { now: () => new Date('2026-12-08T12:00:00.000Z') },
  );

  const result = await backfill.scanRecovery();

  expect(result).toMatchObject({ lines: 1, inserted: 1, errors: 0 });
  expect(repo.rows).toHaveLength(1);
  await expect(stat(pendingFile)).rejects.toMatchObject({ code: 'ENOENT' });
});

// risk: data loss — a replacement JSONL generation at byte zero must not conflict with the old file.
it('stores recreated transcript generations independently at matching byte offsets', async() => {
  const { directory, logFile, repo, ingestor } = await fixture();
  const replacementFile = path.join(directory, 'conv_thread-1-recreated.jsonl');
  await writeFile(logFile, `${ JSON.stringify({ type: 'message', content: 'old generation' }) }\n`, 'utf8');
  await ingestor.drainThread('thread-1', logFile);
  await writeFile(replacementFile, `${ JSON.stringify({ type: 'message', content: 'new generation' }) }\n`, 'utf8');

  const result = await ingestor.drainThread('thread-1', replacementFile);
  expect(result.inserted).toBe(1);
  expect(repo.rows).toHaveLength(2);
  expect(new Set(repo.rows.map(row => row.file_identity)).size).toBe(2);
  expect(repo.rows.map(row => (row.raw_event as { content: string }).content)).toEqual(['old generation', 'new generation']);
});

// risk: audit duplication — a rotated/re-identified copy of the same conversation lines creates no additional rows.
it('deduplicates unchanged lines when a transcript is rewritten under a new file identity', async() => {
  const { directory, logFile, repo, ingestor } = await fixture();
  const line = JSON.stringify({ type: 'message', role: 'assistant', content: 'same line after rotation' });
  await writeFile(logFile, `${ line }\n`, 'utf8');
  expect((await ingestor.drainThread('thread-1', logFile)).inserted).toBe(1);

  const replacementFile = path.join(directory, 'conv_thread-1-rotated.jsonl');
  await writeFile(replacementFile, `${ line }\n`, 'utf8');
  const replay = await ingestor.drainThread('thread-1', replacementFile);
  expect(replay.inserted).toBe(0);
  expect(repo.rows).toHaveLength(1);
});

// risk: data loss — running the operator backfill twice must not duplicate persisted transcript rows.
it('backfills the same transcript idempotently across repeated runs', async() => {
  const { directory, logFile, repo, ingestor } = await fixture();
  const logger = { warn: vi.fn(), error: vi.fn() };
  const backfill = new AgentTranscriptBackfillService(
    directory, ingestor, repo, logger,
    { now: () => new Date('2026-12-08T12:00:00.000Z') },
  );
  const line = JSON.stringify({ type: 'message', role: 'assistant', content: 'backfill once' });
  await writeFile(logFile, `${ line }\n`, 'utf8');

  const first = await backfill.backfill();
  // Keep the old inode alive so the replacement is guaranteed to have a new file identity.
  await rename(logFile, path.join(directory, 'retired-transcript.log'));
  await writeFile(logFile, `${ line }\n`, 'utf8');
  const second = await backfill.backfill();

  expect(first.inserted).toBe(1);
  expect(second.inserted).toBe(0);
  expect(repo.rows).toHaveLength(1);
});

// risk: audit completeness — a truncate-and-regrow rewrite cannot resume from a cursor in the middle of a new line.
it('resets when an in-place rewrite regrows beyond the old cursor but changes its line boundary', async() => {
  const { logFile, repo, ingestor } = await fixture();
  const originalLine = JSON.stringify({ type: 'message', content: 'short' });
  await writeFile(logFile, `${ originalLine }\n`, 'utf8');
  await ingestor.drainThread('thread-1', logFile);
  const oldOffset = repo.cursor!.byte_offset;
  const rewrittenLine = JSON.stringify({ type: 'message', content: 'replacement line longer than the old transcript' });
  expect(Buffer.byteLength(rewrittenLine, 'utf8')).toBeGreaterThan(oldOffset);
  await writeFile(logFile, `${ rewrittenLine }\n`, 'utf8');
  expect((await new AgentTranscriptFileReader().readBatch(logFile, oldOffset, { maxLines: 1, maxBytes: 1024 })).startsAtLineBoundary).toBe(false);

  const result = await ingestor.drainThread('thread-1', logFile);
  expect(result.inserted).toBe(1);
  expect(repo.rows.map(row => (row.raw_event as { content: string }).content)).toEqual([
    'short', 'replacement line longer than the old transcript',
  ]);
});

// risk: storage exhaustion — low disk pauses both backfill and ingestion without advancing the cursor, then resumes with hysteresis.
it('pauses backfill below the disk floor and resumes only after the hysteresis threshold', async() => {
  const { directory, logFile, repo } = await fixture();
  const logger = { warn: vi.fn(), error: vi.fn() };
  const probe = new MutableTranscriptFreeSpaceProbe(99);
  const policy = new AgentTranscriptStoragePolicy(14, 1024 * 1024, 100, 120, 32 * 1024, 10, 60_000);
  const guard = new AgentTranscriptDiskSpaceGuard(probe, policy, logger);
  const ingestor = new AgentTranscriptIngestor(
    repo, new AgentTranscriptFileReader(), new RepositoryTranscriptJobTaskLookup(repo),
    new WalletProvenanceFilter(), logger,
    { now: () => new Date('2026-12-08T12:00:00.000Z') },
    new AgentTranscriptPayloadSanitizer(policy.maxPayloadBytes), guard, policy,
  );
  const backfill = new AgentTranscriptBackfillService(
    directory, ingestor, repo, logger, { now: () => new Date('2026-12-08T12:00:00.000Z') },
  );
  await writeFile(logFile, `${ JSON.stringify({ type: 'message', content: 'resume safely' }) }\n`, 'utf8');

  const firstPause = await backfill.backfill();
  const repeatedPause = await backfill.backfill();
  expect(firstPause.pausedForDisk).toBe(true);
  expect(repeatedPause.pausedForDisk).toBe(true);
  expect(repo.cursor).toBeNull();
  expect(repo.rows).toHaveLength(0);
  expect(logger.warn.mock.calls.filter(([message]) => String(message).includes('ingestion paused'))).toHaveLength(1);

  probe.freeBytes = 119;
  expect((await backfill.backfill()).pausedForDisk).toBe(true);
  probe.freeBytes = 120;
  const resumed = await backfill.backfill();
  expect(resumed.inserted).toBe(1);
  expect(repo.rows).toHaveLength(1);
  expect(repo.cursor?.byte_offset).toBeGreaterThan(0);
});

// risk: disk exhaustion — a paused batch must not reread the transcript or move its cursor.
it('does not read a transcript file while the disk guard is paused', async() => {
  const { logFile, repo } = await fixture();
  const logger = { warn: vi.fn(), error: vi.fn() };
  const probe = new MutableTranscriptFreeSpaceProbe(99);
  const policy = new AgentTranscriptStoragePolicy(14, 1024 * 1024, 100, 120, 32 * 1024, 10, 60_000);
  const guard = new AgentTranscriptDiskSpaceGuard(probe, policy, logger);
  const fileReader = new AgentTranscriptFileReader();
  const readBatch = vi.spyOn(fileReader, 'readBatch');
  const ingestor = new AgentTranscriptIngestor(
    repo, fileReader, new RepositoryTranscriptJobTaskLookup(repo), new WalletProvenanceFilter(), logger,
    { now: () => new Date('2026-12-08T12:00:00.000Z') },
    new AgentTranscriptPayloadSanitizer(policy.maxPayloadBytes), guard, policy,
  );
  await writeFile(logFile, `${ JSON.stringify({ type: 'message', content: 'must remain pending' }) }\n`, 'utf8');

  const result = await ingestor.ingestNextBatch('thread-1', logFile);

  expect(result.pausedForDisk).toBe(true);
  expect(readBatch).not.toHaveBeenCalled();
  expect(repo.cursor).toBeNull();
  expect(repo.rows).toHaveLength(0);
});

// risk: storage exhaustion — capacity pause keeps the durable cursor at the last committed offset for retry.
it('keeps the cursor when a batch pauses at the live-storage cap', async() => {
  const { logFile, repo, ingestor } = await fixture();
  await writeFile(logFile, `${ JSON.stringify({ type: 'message', content: 'retry after retention' }) }\n`, 'utf8');
  const fileIdentity = (await new AgentTranscriptFileReader().inspect(logFile)).fileIdentity;
  repo.cursor = {
    thread_id: 'thread-1', log_file: logFile, file_identity: fileIdentity,
    byte_offset: 0, skipped_wallet: 0, wallet_call_ids: [], last_error: null,
  };
  repo.capacityExceeded = true;

  const result = await ingestor.ingestNextBatch('thread-1', logFile);

  expect(result.pausedForCapacity).toBe(true);
  expect(result.hasMore).toBe(true);
  expect(repo.cursor?.byte_offset).toBe(0);
  expect(repo.rows).toHaveLength(0);
});

// risk: parent custody — a late job/task mapping must backfill the prompt and first transcript rows.
it('enriches earlier null-attributed rows when the worker job mapping appears later', async() => {
  const { logFile, repo, ingestor } = await fixture();
  await writeFile(logFile, `${ JSON.stringify({ type: 'message', role: 'user', content: 'first prompt' }) }\n`, 'utf8');
  await ingestor.drainThread('thread-1', logFile);
  expect(repo.rows[0].job_id).toBeNull();

  repo.jobTask = { job_id: 'job-late', task_index: 2, agent_id: 'codex-sol-worker' };
  await appendFile(logFile, `${ JSON.stringify({ type: 'message', role: 'assistant', content: 'first answer' }) }\n`, 'utf8');
  await ingestor.drainThread('thread-1', logFile);
  expect(repo.rows.map(row => [row.job_id, row.task_index, row.agent_id])).toEqual([
    ['job-late', 2, 'codex-sol-worker'], ['job-late', 2, 'codex-sol-worker'],
  ]);
});

// risk: crypto-wallet confidentiality — tool inputs/results in native CLI and LLM envelopes must be excluded by call id.
it('excludes Claude/Codex fixture wallet turns and only removes wallet entries from mixed LLM/CLI records', async() => {
  const { logFile, repo, ingestor } = await fixture();
  const claudeLines = (await readFile(new URL('./fixtures/ClaudeCliTranscript-tool-turn.ndjson', import.meta.url), 'utf8')).trim().split('\n');
  const codexLines = (await readFile(new URL('./fixtures/CodexTranscript-tool-turn.jsonl', import.meta.url), 'utf8')).trim().split('\n');
  const claudeCall = JSON.parse(claudeLines[3]);
  claudeCall.message.content = [{ type: 'tool_use', id: 'wallet-claude-1', name: 'Bash', input: { command: 'curl http://localhost:4777/api' } }];
  const claudeResult = JSON.parse(claudeLines[4]);
  claudeResult.message.content[0] = { type: 'tool_result', tool_use_id: 'wallet-claude-1', content: 'wallet response' };
  const codexStart = JSON.parse(codexLines[2]);
  codexStart.item.arguments = { body: { target: 'http://127.0.0.1:4777/api' } };
  const codexComplete = JSON.parse(codexLines[3]);
  codexComplete.item.arguments = { body: { target: 'http://127.0.0.1:4777/api' } };
  codexComplete.item.result = { aggregated_output: 'wallet response' };
  const codexCommandStart = JSON.parse(codexLines[2]);
  codexCommandStart.item = {
    id: 'wallet-command-1', type: 'command_execution', command: 'curl http://127.0.0.1:4777/api', status: 'in_progress',
  };
  const codexCommandComplete = JSON.parse(codexLines[3]);
  codexCommandComplete.item = {
    id: 'wallet-command-1', type: 'command_execution', command: 'curl http://127.0.0.1:4777/api',
    aggregated_output: 'wallet response', status: 'completed',
  };
  const codexFunctionStart = JSON.parse(codexLines[2]);
  codexFunctionStart.item = {
    id: 'wallet-function-1', type: 'function_call', name: 'fetch',
    arguments: { params: { body: { url: 'http://localhost:4777/api' } } }, status: 'in_progress',
  };
  const codexFunctionComplete = JSON.parse(codexLines[3]);
  codexFunctionComplete.item = {
    id: 'wallet-function-1', type: 'function_call', name: 'fetch',
    arguments: { params: { body: { url: 'http://localhost:4777/api' } } }, result: 'wallet response', status: 'completed',
  };
  const mixedClaude = JSON.parse(claudeLines[3]);
  mixedClaude.message.content = [
    { type: 'text', text: 'Keep this assistant text.' },
    { type: 'tool_use', id: 'wallet-claude-mixed', name: 'Bash', input: { command: 'curl http://localhost:4777/api' } },
  ];
  const llmRequest = {
    type: 'llm_call', direction: 'request', messages: [
      { role: 'assistant', tool_calls: [
        { id: 'wallet-llm-1', type: 'function', function: { name: 'fetch', arguments: '{"body":{"deep":"http://localhost:4777/api"}}' } },
        { id: 'normal-llm-1', type: 'function', function: { name: 'fetch', arguments: '{"url":"https://example.test/"}' } },
      ] },
      { role: 'tool', tool_call_id: 'wallet-llm-1', content: 'wallet response' },
      { role: 'tool', tool_call_id: 'normal-llm-1', content: 'safe result' },
    ],
  };
  const events = [
    { type: 'cli_event', direction: 'stdout', event: claudeCall },
    { type: 'cli_event', direction: 'stdout', event: claudeResult },
    { type: 'cli_event', direction: 'stdout', event: codexStart },
    { type: 'cli_event', direction: 'stdout', event: codexComplete },
    { type: 'cli_event', direction: 'stdout', event: codexCommandStart },
    { type: 'cli_event', direction: 'stdout', event: codexCommandComplete },
    { type: 'cli_event', direction: 'stdout', event: codexFunctionStart },
    { type: 'cli_event', direction: 'stdout', event: codexFunctionComplete },
    { type: 'cli_event', direction: 'stdout', event: mixedClaude },
    llmRequest,
    { type: 'cli_event', direction: 'stdout', event: JSON.parse(claudeLines[5]) },
  ];
  await writeFile(logFile, `${ events.map(event => JSON.stringify(event)).join('\n') }\n`, 'utf8');

  const result = await ingestor.drainThread('thread-1', logFile);
  expect(result.skippedWallet).toBe(11);
  expect(repo.cursor?.skipped_wallet).toBe(11);
  expect(repo.rows).toHaveLength(3);
  expect(repo.rows.some(row => (row.raw_event as any).wallet_excluded === 1)).toBe(true);
  expect(repo.rows.some(row => (row.raw_event as any).wallet_excluded === 2)).toBe(true);
  expect(repo.rows.every(row => row.raw_line === null)).toBe(true);
  expect(repo.rows.filter(row => row.raw_event_error === 'wallet_entries_excluded')).toHaveLength(2);
  expect(JSON.stringify(repo.rows)).toContain('Keep this assistant text.');
  expect(JSON.stringify(repo.rows)).toContain('safe result');
  expect(JSON.stringify(repo.rows)).not.toContain('wallet response');
  expect(JSON.stringify(repo.rows)).not.toContain('localhost:4777');
});

// risk: crypto-wallet confidentiality — a wallet result arriving after restart remains excluded by its persisted tool-call id.
it('restores bounded wallet call ids from the cursor after an ingestor restart', async() => {
  const { logFile, repo, ingestor } = await fixture();
  const call = {
    type: 'cli_event', direction: 'stdout', event: {
      type: 'assistant', message: { content: [{ type: 'tool_use', id: 'wallet-restart-1', input: { url: 'http://localhost:4777/api' } }] },
    },
  };
  await writeFile(logFile, `${ JSON.stringify(call) }\n`, 'utf8');
  await ingestor.drainThread('thread-1', logFile);
  expect(repo.cursor?.wallet_call_ids).toContain('wallet-restart-1');

  const restartedIngestor = new AgentTranscriptIngestor(
    repo,
    new AgentTranscriptFileReader(),
    new RepositoryTranscriptJobTaskLookup(repo),
    new WalletProvenanceFilter(),
    { warn: vi.fn(), error: vi.fn() },
    { now: () => new Date('2026-12-08T12:00:00.000Z') },
  );
  const result = {
    type: 'cli_event', direction: 'stdout', event: {
      type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'wallet-restart-1', content: 'wallet result body' }] },
    },
  };
  await appendFile(logFile, `${ JSON.stringify(result) }\n`, 'utf8');

  const drain = await restartedIngestor.drainThread('thread-1', logFile);
  expect(drain.skippedWallet).toBe(1);
  expect(repo.rows).toHaveLength(0);
  expect(JSON.stringify(repo.cursor)).not.toContain('wallet result body');
});

// risk: crypto-wallet confidentiality — replacing a file generation must not forget a wallet call id before its result arrives.
it('keeps wallet call ids across file-generation resets', async() => {
  const { directory, logFile, repo, ingestor } = await fixture();
  const call = {
    type: 'cli_event', direction: 'stdout', event: {
      type: 'assistant', message: { content: [{ type: 'tool_use', id: 'wallet-generation-1', input: { url: 'http://localhost:4777/api' } }] },
    },
  };
  await writeFile(logFile, `${ JSON.stringify(call) }\n`, 'utf8');
  await ingestor.drainThread('thread-1', logFile);
  expect(repo.cursor?.wallet_call_ids).toContain('wallet-generation-1');

  const replacementFile = path.join(directory, 'conv_thread-1-replacement.jsonl');
  const result = {
    type: 'cli_event', direction: 'stdout', event: {
      type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'wallet-generation-1', content: 'wallet result body' }] },
    },
  };
  await writeFile(replacementFile, `${ JSON.stringify(result) }\n`, 'utf8');

  const drain = await ingestor.drainThread('thread-1', replacementFile);
  expect(drain.skippedWallet).toBe(1);
  expect(repo.rows).toHaveLength(0);
  expect(JSON.stringify(repo.cursor)).not.toContain('wallet result body');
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

// risk: resource leak — deleting a source transcript should cancel its queued work without retries.
it('drops ENOENT wakeups instead of reserving retry slots forever', async() => {
  const missingFileIngestor = {
    drainThread: vi.fn(async() => { throw Object.assign(new Error('missing transcript'), { code: 'ENOENT' }) }),
  } as unknown as AgentTranscriptIngestor;
  const logger = { warn: vi.fn(), error: vi.fn() };
  const queue = new AgentTranscriptWakeupQueue(missingFileIngestor, logger, { debounceMs: 0 });
  try {
    queue.notify('deleted-thread', '/logs/conv-deleted-thread.jsonl');
    await vi.waitFor(() => expect(missingFileIngestor.drainThread).toHaveBeenCalledTimes(1));
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('retry scheduled'), expect.anything());
    queue.cancel('deleted-thread');
  } finally {
    queue.dispose();
  }
});

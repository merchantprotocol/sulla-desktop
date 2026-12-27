// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({
  ConversationHistoryModel: {
    recordConversation: async() => undefined,
    closeConversation:  async() => undefined,
    updateActivity:     async() => undefined,
  },
}));

import {
  AgentTranscriptDirectWriter,
  type TranscriptDatabaseAvailability,
  type TranscriptIngestGate,
  type TranscriptRowStore,
} from '@pkg/agent/services/AgentTranscriptDirectWriter';
import { AgentTranscriptRecordEncoder } from '@pkg/agent/services/AgentTranscriptRecordEncoder';
import type { AgentTranscriptRuntimePort } from '@pkg/agent/services/AgentTranscriptRuntime';
import { AgentTranscriptSpool } from '@pkg/agent/services/AgentTranscriptSpool';
import { AgentTranscriptWalletSeal } from '@pkg/agent/services/AgentTranscriptWalletSeal';
import { PromptSnapshotDeduplicator } from '@pkg/agent/services/PromptSnapshotDeduplicator';
import { SullaLogger } from '@pkg/agent/services/SullaLogger';
import { FileWalletCallIdStore } from '@pkg/agent/services/FileWalletCallIdStore';
import { WalletCallIdRegistry } from '@pkg/agent/services/WalletCallIdRegistry';
import { WalletProvenanceFilter } from '@pkg/agent/services/WalletProvenanceFilter';
import type { TrainingLogsState } from '@pkg/agent/services/TrainingLogsPreference';
import { TrainingLogExportWriter } from '@pkg/agent/services/trainingLogs/TrainingLogExportWriter';

import { TranscriptPgliteDatabase } from '../../../Support/TranscriptPgliteDatabase';

/** Postgres connection state as PostgresClient reports it. */
class FakeAvailability implements TranscriptDatabaseAvailability {
  private readonly listeners = new Set<() => void>();

  constructor(public connected: boolean) {}

  isConnected() {
    return this.connected;
  }

  onAvailable(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  comeUp() {
    this.connected = true;
    for (const listener of [...this.listeners]) listener();
  }
}

/** The real spool; freeze() makes later async appends never finish, like a process that is about to exit. */
class FreezableSpool extends AgentTranscriptSpool {
  private frozen = false;

  freeze(): void {
    this.frozen = true;
  }

  override append(threadId: string, text: string): Promise<void> {
    return this.frozen ? new Promise<void>(() => undefined) : super.append(threadId, text);
  }
}

const quiet = { warn: () => undefined, error: () => undefined, info: () => undefined };

/** One app process: the logger, its one wallet seal and the direct writer, over a real spool folder and Postgres. */
class TranscriptProcess implements AgentTranscriptRuntimePort {
  readonly walletSeal: AgentTranscriptWalletSeal;
  readonly writer: AgentTranscriptDirectWriter;
  readonly logger: SullaLogger;
  readonly spool: FreezableSpool;

  constructor(
    readonly logsDir: string,
    database: TranscriptPgliteDatabase,
    readonly availability: FakeAvailability,
    readonly walletCallIds: WalletCallIdRegistry = new WalletCallIdRegistry(),
    trainingLogs: TrainingLogExportWriter | null = null,
    options: { store?: TranscriptRowStore; ingestGate?: TranscriptIngestGate } = {},
  ) {
    this.walletSeal = new AgentTranscriptWalletSeal(new WalletProvenanceFilter(walletCallIds));
    const repository = database.repository();
    this.spool = new FreezableSpool(logsDir);
    this.writer = new AgentTranscriptDirectWriter(
      new AgentTranscriptRecordEncoder(this.walletSeal, new PromptSnapshotDeduplicator()),
      this.spool,
      options.store ?? repository,
      { findByThreadId: async() => null },
      availability,
      options.ingestGate ?? { canIngest: async() => true },
      quiet,
    );
    this.logger = new SullaLogger(this, trainingLogs);
  }

  start() {
    this.writer.start(null);
    return this;
  }

  /** The one seal SullaLogger applies before any sink sees the event. */
  seal(threadId: string, event: Record<string, unknown>) {
    return this.walletSeal.seal(threadId, event);
  }

  // AgentTranscriptRuntimePort
  accept = (threadId: string, sealed: Parameters<AgentTranscriptRuntimePort['accept']>[1]) => this.writer.accept(threadId, sealed);
  flushThread = (threadId: string, timeoutMs?: number) => this.writer.flushThreadDurably(threadId, timeoutMs);
  flushAll = (timeoutMs?: number) => this.writer.flushAllDurably(timeoutMs);
  flushThreadForRead = (threadId: string) => this.writer.flushThreadForRead(threadId);
  flushAllForRead = () => this.writer.flushAllForRead();
  forgetPromptState = (threadId: string) => this.writer.forgetPromptState(threadId);
  backfill = async() => ({}) as never;
}

const roots: string[] = [];
const processes: TranscriptProcess[] = [];
// One in-process Postgres per file (it takes a while to boot); each test uses its own thread ids.
let sharedDatabase: TranscriptPgliteDatabase;

beforeAll(async() => {
  sharedDatabase = await TranscriptPgliteDatabase.create();
}, 180_000);

afterAll(async() => {
  await sharedDatabase?.close();
});

async function setup(connected = true) {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-direct-'));
  roots.push(logsDir);
  const database = sharedDatabase;
  database.down = !connected;
  return { logsDir, database };
}

function launch(
  logsDir: string,
  database: TranscriptPgliteDatabase,
  availability: FakeAvailability,
  walletCallIds?: WalletCallIdRegistry,
  trainingLogs: TrainingLogExportWriter | null = null,
  options: { store?: TranscriptRowStore; ingestGate?: TranscriptIngestGate } = {},
): TranscriptProcess {
  const app = new TranscriptProcess(logsDir, database, availability, walletCallIds, trainingLogs, options);
  processes.push(app);
  return app.start();
}

function spoolFiles(logsDir: string): string[] {
  const folder = path.join(logsDir, AgentTranscriptSpool.folderName);
  return fs.existsSync(folder) ? fs.readdirSync(folder).filter(name => name.endsWith('.spool')) : [];
}

function logFiles(logsDir: string): string[] {
  return (fs.readdirSync(logsDir, { recursive: true }) as string[])
    .filter(name => /\.log$|\.jsonl$|^index\./.test(path.basename(name)));
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

let clock = 0;
function at(): string {
  clock += 1;
  return new Date(Date.UTC(2026, 11, 15, 18, 0, 0, clock)).toISOString();
}

function numbered(count: number, offset = 0) {
  return Array.from({ length: count }, (_, index) => ({ ts: at(), type: 'message', role: 'assistant', content: `step ${ offset + index }` }));
}

afterEach(async() => {
  for (const app of processes.splice(0)) app.writer.dispose();
  sharedDatabase.down = false;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('Agent transcript goes straight to Postgres', () => {
  // Human story: with Training logs off, a sub-agent's whole conversation (prompt, assistant messages, tool calls and full results) is still saved in Postgres, and no per-agent .log or other conversation file is written.
  // Requested: 2026-12-15 17:32 PT (switch, "get rid of the <agent>_<id>.log") · audit transcripts 2026-12-08
  // Source: TRAINING-LOGS-BRIEF.md · ACCEPTANCE-training-logs.md L2, L3 · AGENT-TRANSCRIPTS-IN-PG-BRIEF.md
  // Regression caught: an event type missing from Postgres, a prompt or tool result cut to a stub, the spool left behind, or <agent>_<id>.log / conv_*.jsonl / index files written.
  it('stores every event type in full with the switch off and writes no conversation file', async() => {
    const { logsDir, database } = await setup();
    const app = launch(logsDir, database, new FakeAvailability(true));
    const thread = 'thread-l3';
    const bigToolResult = 'R'.repeat(100 * 1024);
    const bigContext = 'C'.repeat(64 * 1024);
    const system = 'Synthetic system prompt. '.repeat(400);
    const tools = [{ name: 'exec', description: 'Run a command', input_schema: { type: 'object' } }];

    app.logger.logGraphStarted(thread, 'Worker', { agentId: 'sonnet-worker' });
    app.logger.logMessage(thread, 'user', 'Please run the synthetic task.');
    app.logger.log(thread, { ts: at(), type: 'llm_call', direction: 'request', model: 'synthetic', system, tools, messages: [{ role: 'user', content: bigContext }] });
    app.logger.log(thread, { ts: at(), type: 'llm_call', direction: 'response', model: 'synthetic', content: 'calling exec' });
    app.logger.log(thread, { ts: at(), type: 'tool_call', toolCallId: 'call-1', toolName: 'exec', args: { command: 'ls' }, result: bigToolResult });
    app.logger.logMessage(thread, 'assistant', 'All done.');
    app.logger.logGraphCompleted(thread, 'completed');

    expect(await app.flushThread(thread, 10_000)).toBe(true);
    const events = await database.rawEvents(thread);

    expect(events.map(event => event.type)).toEqual([
      'graph_started', 'message', 'prompt_snapshot', 'llm_call', 'llm_call', 'tool_call', 'message', 'graph_completed',
    ]);
    const snapshot = events[2];
    expect(snapshot.system).toBe(system);
    expect(snapshot.tools).toEqual(tools);
    expect(snapshot.messages).toEqual([{ role: 'user', content: bigContext }]);
    expect(events[3].promptRef).toBe(snapshot.snapshotId);
    expect(events[5].result).toBe(bigToolResult);
    expect(events[6].content).toBe('All done.');

    expect(spoolFiles(logsDir)).toEqual([]);
    expect(logFiles(logsDir)).toEqual([]);
  });

  // Human story: Postgres is down when Sulla starts and comes up later; nothing logged meanwhile is lost or reordered, and the temporary spool file is deleted once saved.
  // Requested: 2026-12-15 17:32 PT (transcript kept with the switch off)
  // Source: ACCEPTANCE-training-logs.md L4 · AGENT-TRANSCRIPTS-IN-PG-BRIEF.md
  // Regression caught: events dropped while Postgres is down, saved out of order after it comes up, or a spool file left on disk after saving.
  it('keeps every event, in order, while Postgres is down and deletes the spool once saved', async() => {
    const { logsDir, database } = await setup(false);
    const availability = new FakeAvailability(false);
    const app = launch(logsDir, database, availability);
    const thread = 'thread-pg-down';
    const sent = numbered(40);

    for (const event of sent) expect(app.logger.log(thread, event)).toBe(true);
    await waitFor(() => spoolFiles(logsDir).length === 1);
    expect(await database.rowCount(thread)).toBe(0);

    database.down = false;
    availability.comeUp();
    expect(await app.flushThread(thread, 10_000)).toBe(true);

    expect((await database.rawEvents(thread)).map(event => event.content)).toEqual(sent.map(event => event.content));
    expect(spoolFiles(logsDir)).toEqual([]);
  });

  // Human story: Sulla is quit (or force-quit after the spool was written) while Postgres is down; on the next start the spool is replayed in order, a second replay adds nothing, and the spool is deleted.
  // Requested: 2026-12-15 17:32 PT
  // Source: ACCEPTANCE-training-logs.md L4 · TRAINING-LOGS-BRIEF.md break-it charter ("Quit or force-quit Sulla mid-run")
  // Regression caught: rows lost at exit, replayed out of order, duplicated when the same spool is replayed twice, or the spool never deleted.
  it('replays a spool left by a quit run, FIFO and idempotently, then deletes it', async() => {
    const { logsDir, database } = await setup(false);
    const thread = 'thread-crash';
    const first = launch(logsDir, database, new FakeAvailability(false));
    const sent = numbered(25);

    for (const event of sent.slice(0, 20)) first.logger.log(thread, event);
    await waitFor(() => spoolFiles(logsDir).length === 1);
    // These five never reach the async append before the process exits.
    first.spool.freeze();
    for (const event of sent.slice(20)) first.logger.log(thread, event);
    await new Promise(resolve => setTimeout(resolve, 20));
    first.writer.flushSyncOnExit();
    first.writer.dispose();

    const spoolPath = path.join(logsDir, AgentTranscriptSpool.folderName, spoolFiles(logsDir)[0]);
    const leftOver = fs.readFileSync(spoolPath);

    database.down = false;
    const second = launch(logsDir, database, new FakeAvailability(true));
    await waitFor(() => spoolFiles(logsDir).length === 0);
    expect((await database.rawEvents(thread)).map(event => event.content)).toEqual(sent.map(event => event.content));
    second.writer.dispose();

    // The same spool replayed again (e.g. deleted only after a second crash) inserts nothing new.
    fs.mkdirSync(path.dirname(spoolPath), { recursive: true });
    fs.writeFileSync(spoolPath, leftOver);
    launch(logsDir, database, new FakeAvailability(true));
    await waitFor(() => spoolFiles(logsDir).length === 0);
    expect(await database.rowCount(thread)).toBe(25);
  });

  // Human story: Postgres restarts in the middle of a run; events logged before, during and after the outage are all saved once, in order.
  // Requested: 2026-12-15 17:32 PT
  // Source: ACCEPTANCE-training-logs.md L4 · TRAINING-LOGS-BRIEF.md break-it charter ("restarting mid-run")
  // Also protects: Jonathon, 2026-12-23 · slow-backend follow-ups epic / PR #4492 (persist failure replays exactly once from spool)
  // Regression caught: events logged during the outage dropped, duplicated or saved after later ones.
  it('saves events across a Postgres restart mid-run without loss, duplicates or reordering', async() => {
    const { logsDir, database } = await setup();
    const availability = new FakeAvailability(true);
    const app = launch(logsDir, database, availability);
    const thread = 'thread-restart';
    const sent = numbered(30);

    for (const event of sent.slice(0, 10)) app.logger.log(thread, event);
    expect(await app.flushThread(thread, 10_000)).toBe(true);

    database.down = true;
    availability.connected = false;
    for (const event of sent.slice(10, 20)) app.logger.log(thread, event);
    await waitFor(() => spoolFiles(logsDir).length === 1);

    database.down = false;
    availability.comeUp();
    for (const event of sent.slice(20)) app.logger.log(thread, event);
    expect(await app.flushThread(thread, 10_000)).toBe(true);

    expect((await database.rawEvents(thread)).map(event => event.content)).toEqual(sent.map(event => event.content));
    expect(spoolFiles(logsDir)).toEqual([]);
  });

  // Story: Interactive transcript reads stay bounded when slow-backend ingestion is paused
  // Asked: 2026-12-23 · Source: slow-backend follow-ups epic, PR #4492 round-2 review
  // Catches: a read barrier waiting for durable replay or throwing while the ingest gate is paused
  it('returns from the read barrier within its bound while ingest is paused', async() => {
    const { logsDir, database } = await setup();
    const app = launch(logsDir, database, new FakeAvailability(true), undefined, null, {
      ingestGate: { canIngest: async() => false },
    });
    const thread = 'thread-read-barrier-paused';
    app.logger.log(thread, numbered(1)[0]);
    await waitFor(() => spoolFiles(logsDir).length === 1);

    const startedAt = Date.now();
    await expect(app.writer.flushThreadForRead(thread, 50)).resolves.toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(await database.rowCount(thread)).toBe(0);
  });

  // Story: Rows arriving during a slow insert are still saved exactly once after that insert drains
  // Asked: 2026-12-23 · Source: slow-backend follow-ups epic, PR #4492 round-2 review (S1)
  // Catches: insertRequested being cleared when the accumulator drains, stranding the later row in the spool
  it('honors an insert request made while the buffered batch is draining', async() => {
    const { logsDir, database } = await setup();
    const repository = database.repository();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve });
    let calls = 0;
    const store: TranscriptRowStore = {
      getWalletCallIds: threadId => repository.getWalletCallIds(threadId),
      insertDirectBatch: async input => {
        calls += 1;
        if (calls === 1) await blocked;
        return repository.insertDirectBatch(input);
      },
    };
    const app = launch(logsDir, database, new FakeAvailability(true), undefined, null, { store });
    const thread = 'thread-insert-requested';
    app.logger.log(thread, numbered(1)[0]);
    await waitFor(() => calls === 1);
    app.logger.log(thread, numbered(1, 1)[0]);
    const durable = app.writer.flushThreadDurably(thread, 10_000);
    release();

    await expect(durable).resolves.toBe(true);
    expect((await database.rawEvents(thread)).map(event => event.content)).toEqual(['step 0', 'step 1']);
    expect(spoolFiles(logsDir)).toEqual([]);
  });

  // Story: A disconnected database is probed again so a deferred buffered row is not stranded
  // Asked: 2026-12-23 · Source: slow-backend follow-ups epic, PR #4492 round-2 review (S2)
  // Catches: the accumulator's deferred callback failing to enlist the lane in database probing
  it('re-attempts a deferred buffered row when the database becomes reachable without a signal', async() => {
    const { logsDir, database } = await setup();
    const availability = new FakeAvailability(false);
    const app = launch(logsDir, database, availability);
    const thread = 'thread-deferred-probe';
    app.logger.log(thread, numbered(1)[0]);
    await waitFor(() => spoolFiles(logsDir).length === 1);
    // Exercise the callback at the writer boundary; the observable contract is
    // that its probe eventually saves the already-buffered row without onAvailable.
    (app.writer as unknown as { onBufferedBatchDeferred(id: string): void }).onBufferedBatchDeferred(thread);
    availability.connected = true;

    await waitFor(async() => await database.rowCount(thread) === 1, 5_000);
    expect((await database.rawEvents(thread)).map(event => event.content)).toEqual(['step 0']);
  });

  // Story: Repeated bounded durable flushes cannot accumulate unbounded lane waiters while the DB is slow
  // Asked: 2026-12-23 · Source: slow-backend follow-ups epic, PR #4492 round-2 review (S3)
  // Catches: each timed-out caller starting another flush operation instead of sharing the in-flight one
  it('coalesces repeated timed-out durable flushes and later completes the same rows once', async() => {
    const { logsDir, database } = await setup();
    const repository = database.repository();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve });
    const insertDirectBatch = vi.fn(async(input: Parameters<TranscriptRowStore['insertDirectBatch']>[0]) => {
      await blocked;
      return repository.insertDirectBatch(input);
    });
    const app = launch(logsDir, database, new FakeAvailability(true), undefined, null, {
      store: { getWalletCallIds: threadId => repository.getWalletCallIds(threadId), insertDirectBatch },
    });
    const thread = 'thread-coalesced-flush';
    app.logger.log(thread, numbered(1)[0]);
    await waitFor(() => insertDirectBatch.mock.calls.length === 1);

    const timedOut = await Promise.all(Array.from({ length: 20 }, () => app.writer.flushThreadDurably(thread, 1)));
    expect(timedOut).toEqual(Array(20).fill(false));
    expect(insertDirectBatch).toHaveBeenCalledTimes(1);
    release();
    await expect(app.writer.flushThreadDurably(thread, 10_000)).resolves.toBe(true);
    expect(await database.rowCount(thread)).toBe(1);
  });

  // Human story: crypto-wallet data never reaches Postgres or the spool, even while Postgres is down.
  // Requested: standing seal (crypto-wallet data is sealed)
  // Source: epic user story 11 · AGENT-TRANSCRIPTS-IN-PG-BRIEF.md
  // Regression caught: a wallet tool call or its later result written to the spool file or to agent_transcript_messages.
  it('keeps wallet tool calls and their results out of the spool and Postgres', async() => {
    const { logsDir, database } = await setup(false);
    const availability = new FakeAvailability(false);
    const app = launch(logsDir, database, availability);
    const thread = 'thread-wallet';
    const walletArgs = { command: 'curl http://localhost:4777/api/synthetic' };

    app.logger.log(thread, { ts: at(), type: 'tool_call', toolCallId: 'w-1', toolName: 'exec', args: walletArgs });
    app.logger.log(thread, { ts: at(), type: 'tool_result', toolCallId: 'w-1', result: 'SYNTHETIC-WALLET-SECRET' });
    app.logger.log(thread, { ts: at(), type: 'message', role: 'assistant', content: 'ordinary reply' });
    await waitFor(() => spoolFiles(logsDir).length === 1);

    const spoolText = fs.readFileSync(path.join(logsDir, AgentTranscriptSpool.folderName, spoolFiles(logsDir)[0]), 'utf-8');
    expect(spoolText).not.toContain('4777');
    expect(spoolText).not.toContain('SYNTHETIC-WALLET-SECRET');

    database.down = false;
    availability.comeUp();
    expect(await app.flushThread(thread, 10_000)).toBe(true);
    const stored = JSON.stringify(await database.rawEvents(thread));
    expect(stored).not.toContain('4777');
    expect(stored).not.toContain('SYNTHETIC-WALLET-SECRET');
    expect(stored).toContain('ordinary reply');
  });

  // Human story: a wallet tool call made before a restart stays sealed after it: its result, logged in the next run (Postgres still down), never reaches the spool, Postgres or the training-log export.
  // Requested: standing seal (crypto-wallet data is sealed); restart case is story A2
  // Source: epic user story 11 · AGENT-TRANSCRIPTS-IN-PG-BRIEF.md · story A2 (PR #3993)
  // Regression caught: wallet call ids kept only in memory (or only in Postgres), so after a restart the wallet result is stored or exported in full.
  it('keeps a wallet result sealed across a restart from the locally saved call ids, in the spool, Postgres and the export', async() => {
    const { logsDir, database } = await setup(false);
    const idsFile = path.join(logsDir, AgentTranscriptSpool.folderName, 'wallet-call-ids.json');
    const thread = 'thread-wallet-restart';
    const walletArgs = { command: 'curl http://localhost:4777/api/synthetic' };

    const firstIds = new WalletCallIdRegistry(new FileWalletCallIdStore(idsFile), quiet);
    firstIds.load();
    const first = launch(logsDir, database, new FakeAvailability(false), firstIds);
    first.logger.log(thread, { ts: at(), type: 'tool_call', toolCallId: 'w-restart', toolName: 'exec', args: walletArgs });
    firstIds.flushSyncOnExit();
    first.writer.flushSyncOnExit();
    first.writer.dispose();

    const savedIds = fs.readFileSync(idsFile, 'utf-8');
    expect(savedIds).toContain('w-restart');
    expect(savedIds).not.toContain('4777');

    const exportDir = path.join(logsDir, 'training-export');
    fs.mkdirSync(exportDir);
    const on: TrainingLogsState = { enabled: true, directory: exportDir };
    const exportWriter = new TrainingLogExportWriter(
      { snapshot: () => on, onChange: () => () => undefined, isDefaultDirectory: () => false },
      undefined, undefined, undefined, undefined, { warn: () => undefined, info: () => undefined },
    );
    const secondIds = new WalletCallIdRegistry(new FileWalletCallIdStore(idsFile), quiet);
    secondIds.load();
    const availability = new FakeAvailability(false);
    const second = launch(logsDir, database, availability, secondIds, exportWriter);

    second.logger.log(thread, { ts: at(), type: 'tool_result', toolCallId: 'w-restart', result: 'SYNTHETIC-WALLET-SECRET-RESTART' });
    second.logger.log(thread, {
      ts: at(), type: 'llm_call', direction: 'request', model: 'synthetic', system: 'sys',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'w-restart', name: 'exec', input: walletArgs }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w-restart', content: 'SYNTHETIC-WALLET-SECRET-RESTART' }] },
        { role: 'user', content: 'ordinary question' },
      ],
    });
    await waitFor(() => spoolFiles(logsDir).length === 1 && fs.existsSync(path.join(exportDir, `conv_${ thread }.jsonl`)));
    const spoolText = fs.readFileSync(path.join(logsDir, AgentTranscriptSpool.folderName, spoolFiles(logsDir)[0]), 'utf-8');

    database.down = false;
    availability.comeUp();
    expect(await second.flushThread(thread, 10_000)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 50));
    const stored = JSON.stringify(await database.rawEvents(thread));
    const exported = fs.readFileSync(path.join(exportDir, `conv_${ thread }.jsonl`), 'utf-8');
    exportWriter.dispose();

    for (const text of [spoolText, stored, exported]) {
      expect(text).not.toContain('SYNTHETIC-WALLET-SECRET');
      expect(text).not.toContain('4777');
    }
    expect(stored).toContain('ordinary question');
    expect(exported).toContain('ordinary question');
  });

  // Human story: the saved wallet call-id file survives normal saves and a bad file never stops Sulla from sealing or saving new ids.
  // Requested: standing seal (crypto-wallet data is sealed)
  // Source: story A2 (PR #3993) · epic user story 11
  // Regression caught: ids learned in a run not saved for the next run, or a corrupt ids file crashing startup / blocking later saves.
  it('saves learned wallet call ids for the next run and recovers from a corrupt ids file', async() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-ids-'));
    roots.push(root);
    const idsFile = path.join(root, 'nested', 'wallet-call-ids.json');

    const first = new WalletCallIdRegistry(new FileWalletCallIdStore(idsFile), quiet);
    first.load();
    first.remember('thread-a', 'call-1');
    first.remember('thread-b', 'call-2');
    await waitFor(() => fs.existsSync(idsFile) && fs.readFileSync(idsFile, 'utf-8').includes('call-2'));

    const next = new WalletCallIdRegistry(new FileWalletCallIdStore(idsFile), quiet);
    next.load();
    expect(next.has('thread-a', 'call-1')).toBe(true);
    expect(next.has('thread-b', 'call-2')).toBe(true);

    fs.writeFileSync(idsFile, '{ torn');
    const afterCorruption = new WalletCallIdRegistry(new FileWalletCallIdStore(idsFile), quiet);
    expect(() => afterCorruption.load()).not.toThrow();
    afterCorruption.remember('thread-c', 'call-3');
    afterCorruption.flushSyncOnExit();

    const recovered = new WalletCallIdRegistry(new FileWalletCallIdStore(idsFile), quiet);
    recovered.load();
    expect(recovered.has('thread-c', 'call-3')).toBe(true);
  });
});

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

import { AgentTranscriptDirectWriter, type TranscriptDatabaseAvailability } from '@pkg/agent/services/AgentTranscriptDirectWriter';
import { AgentTranscriptRecordEncoder } from '@pkg/agent/services/AgentTranscriptRecordEncoder';
import type { AgentTranscriptRuntimePort } from '@pkg/agent/services/AgentTranscriptRuntime';
import { AgentTranscriptSpool } from '@pkg/agent/services/AgentTranscriptSpool';
import { AgentTranscriptWalletSeal } from '@pkg/agent/services/AgentTranscriptWalletSeal';
import { PromptSnapshotDeduplicator } from '@pkg/agent/services/PromptSnapshotDeduplicator';
import { SullaLogger } from '@pkg/agent/services/SullaLogger';
import { WalletProvenanceFilter } from '@pkg/agent/services/WalletProvenanceFilter';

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

const quiet = { warn: () => undefined, error: () => undefined, info: () => undefined };

/** One app process: the logger, its one wallet seal and the direct writer, over a real spool folder and Postgres. */
class TranscriptProcess implements AgentTranscriptRuntimePort {
  readonly walletSeal = new AgentTranscriptWalletSeal(new WalletProvenanceFilter());
  readonly writer: AgentTranscriptDirectWriter;
  readonly logger: SullaLogger;

  constructor(readonly logsDir: string, database: TranscriptPgliteDatabase, readonly availability: FakeAvailability) {
    const repository = database.repository();
    this.writer = new AgentTranscriptDirectWriter(
      new AgentTranscriptRecordEncoder(this.walletSeal, new PromptSnapshotDeduplicator()),
      new AgentTranscriptSpool(logsDir),
      repository,
      { findByThreadId: async() => null },
      availability,
      { canIngest: async() => true },
      quiet,
    );
    this.logger = new SullaLogger(this, null);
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
  flushThread = (threadId: string, timeoutMs?: number) => this.writer.flushThread(threadId, timeoutMs);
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

function launch(logsDir: string, database: TranscriptPgliteDatabase, availability: FakeAvailability): TranscriptProcess {
  const app = new TranscriptProcess(logsDir, database, availability);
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
    // These five are still in memory when the process exits.
    for (const event of sent.slice(20)) first.logger.log(thread, event);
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
});

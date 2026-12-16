// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({ handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>() }));
const history = vi.hoisted(() => ({ records: [] as Array<{ id: string; log_file: string | null }>, flushed: [] as string[] }));

vi.mock('electron', () => ({
  ipcMain:       {
    handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => ipc.handlers.set(channel, handler),
    on:     () => undefined,
  },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: { query: async() => [] } }));
vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({
  ConversationHistoryModel: {
    clearHistory:       async() => history.records,
    deleteConversation: async() => undefined,
  },
}));
vi.mock('@pkg/agent/services/SullaLogger', () => ({
  getSullaLogger: () => ({ flushTranscript: async(id: string) => { history.flushed.push(id); return true } }),
}));
vi.mock('@pkg/main/DatabaseReadGuard', () => ({ getDatabaseReadGuard: () => ({ run: (callback: () => unknown) => callback() }) }));
vi.mock('@pkg/main/mainEvents', () => ({ default: { emit: () => undefined, on: () => undefined } }));
vi.mock('@pkg/main/sync/syncQueue', () => ({ enqueueSyncOp: () => undefined }));

import { AgentTranscriptFileReader } from '@pkg/agent/services/AgentTranscriptFileReader';
import { AgentTranscriptIngestor } from '@pkg/agent/services/AgentTranscriptIngestor';
import { RepositoryTranscriptJobTaskLookup } from '@pkg/agent/services/AgentTranscriptJobTaskLookup';
import { FileLegacyTranscriptImportMarkerStore, LegacyTranscriptImporter } from '@pkg/agent/services/LegacyTranscriptImporter';
import { WalletProvenanceFilter } from '@pkg/agent/services/WalletProvenanceFilter';
import { initConversationHistoryIpc } from '@pkg/main/conversationHistoryIpc';

import { TranscriptPgliteDatabase } from '../../../Support/TranscriptPgliteDatabase';

const quiet = { warn: () => undefined, error: () => undefined, info: () => undefined };
const roots: string[] = [];

function tempLogsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'training-no-delete-'));
  roots.push(dir);
  return dir;
}

/** Content hash plus mtime: any delete, truncate or rewrite changes it. */
function fingerprint(file: string): string {
  const stat = fs.statSync(file);
  return `${ createHash('sha256').update(fs.readFileSync(file)).digest('hex') }:${ stat.size }:${ stat.mtimeMs }`;
}

/** A training-log file older than 30 days, like one an earlier install left. */
function oldTrainingLog(dir: string, name: string, lines: object[]): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  fs.utimesSync(file, fortyDaysAgo, fortyDaysAgo);
  return file;
}

afterEach(() => {
  history.records = [];
  history.flushed = [];
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('No training-log file is ever deleted or truncated', () => {
  // Human story: a user keeps their training logs for as long as they like; clearing or deleting conversations in Sulla never deletes or truncates a conv_<id>.jsonl file.
  // Requested: 2026-12-15 17:36 PT ("no retention time on the training logs")
  // Source: TRAINING-LOGS-BRIEF.md Change 2026-12-15 17:37 PT · ACCEPTANCE-training-logs.md L12
  // Regression caught: the history clear/delete path deleting each record's log_file (the old cleanupFiles behaviour).
  it('leaves conv_*.jsonl files untouched when history is cleared or a conversation is deleted', async() => {
    const dir = tempLogsDir();
    const kept = oldTrainingLog(dir, 'conv_thread-old.jsonl', [{ ts: '2026-11-01T00:00:00.000Z', type: 'message', role: 'user', content: 'keep me' }]);
    const before = fingerprint(kept);
    history.records = [{ id: 'thread-old', log_file: kept }];
    initConversationHistoryIpc();

    for (const channel of ['conversation-history:clear-confirmed', 'conversation-history:delete']) {
      const handler = ipc.handlers.get(channel);
      expect(handler, channel).toBeTypeOf('function');
      await handler!({}, channel.endsWith('delete') ? 'thread-old' : undefined);
    }

    expect(fs.existsSync(kept)).toBe(true);
    expect(fingerprint(kept)).toBe(before);
    // The clear still saved the thread's pending transcript rows first.
    expect(history.flushed).toContain('thread-old');
  });

  describe('legacy transcript import', () => {
    let database: TranscriptPgliteDatabase;

    beforeAll(async() => {
      database = await TranscriptPgliteDatabase.create();
    }, 180_000);

    afterAll(async() => {
      await database?.close();
    });

    // Human story: on upgrade, older conversations in ~/sulla/logs are imported into Postgres once, but the user's conv_*.jsonl files (now training logs) are never deleted or truncated, and text the export adds later is not mistaken for history.
    // Requested: 2026-12-15 17:36 PT (no retention) and 17:38 PT (history comes from the database copy)
    // Source: TRAINING-LOGS-BRIEF.md Change sections 17:37 and 17:39 PT · ACCEPTANCE-training-logs.md L11, L12
    // Regression caught: the importer unlinking or truncating root conv_*.jsonl after import, or importing training-export text appended after the cutover.
    it('imports older root conv_*.jsonl files without deleting or truncating them', async() => {
      const dir = tempLogsDir();
      const thread = 'thread-legacy-l12';
      const file = oldTrainingLog(dir, `conv_${ thread }.jsonl`, [
        { ts: '2026-11-01T00:00:00.000Z', type: 'message', role: 'user', content: 'legacy question' },
        { ts: '2026-11-01T00:00:01.000Z', type: 'message', role: 'assistant', content: 'legacy answer' },
      ]);
      const before = fingerprint(file);
      const repository = database.repository();
      const ingestor = new AgentTranscriptIngestor(
        repository,
        new AgentTranscriptFileReader(),
        new RepositoryTranscriptJobTaskLookup(repository),
        new WalletProvenanceFilter(),
        quiet,
        { now: () => new Date() },
      );
      const importer = new LegacyTranscriptImporter(
        dir,
        ingestor,
        repository,
        new FileLegacyTranscriptImportMarkerStore(path.join(dir, 'transcript-spool', 'legacy-import.json')),
        quiet,
        { now: () => new Date() },
      );

      await importer.importOnce();

      expect((await database.rawEvents(thread)).map(event => event.content)).toEqual(['legacy question', 'legacy answer']);
      expect(fingerprint(file)).toBe(before);

      // The training export appends to the same file after the cutover; a later backfill must not import it, and still deletes nothing.
      fs.appendFileSync(file, `${ JSON.stringify({ ts: '2026-12-15T18:00:00.000Z', type: 'message', role: 'user', content: 'exported later' }) }\n`);
      const afterExport = fingerprint(file);
      await importer.backfill(30);
      await importer.backfill(3650);

      expect(fs.existsSync(file)).toBe(true);
      expect(fingerprint(file)).toBe(afterExport);
      expect((await database.rawEvents(thread)).map(event => event.content)).toEqual(['legacy question', 'legacy answer']);
    });
  });
});

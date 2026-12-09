// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

import { AgentTranscriptPendingFileStore } from '@pkg/agent/services/AgentTranscriptRuntime';

const temporaryDirectories: string[] = [];

afterEach(async() => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

// risk: audit data loss — repeated preservation must keep the file at the recovery scan's stable directory.
it('does not nest transcript-pending on repeated moves', async() => {
  const logsDir = await mkdtemp(path.join(tmpdir(), 'agent-transcript-pending-'));
  temporaryDirectories.push(logsDir);
  const original = path.join(logsDir, 'conv_thread-pending.jsonl');
  await writeFile(original, '{"type":"message"}\n', 'utf8');
  const store = new AgentTranscriptPendingFileStore(logsDir);

  const pending = await store.move('thread-pending', original, '1:2:3');
  const repeated = await store.move('thread-pending', pending, '1:2:3');

  expect(repeated).toBe(pending);
  expect(path.dirname(pending)).toBe(path.join(logsDir, 'transcript-pending'));
  expect(await readFile(pending, 'utf8')).toBe('{"type":"message"}\n');
  expect(await readdir(path.join(logsDir, 'transcript-pending'))).toEqual([path.basename(pending)]);
});

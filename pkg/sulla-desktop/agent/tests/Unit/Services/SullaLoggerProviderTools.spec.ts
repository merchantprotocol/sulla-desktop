// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { appendFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { FileConversationEventAppender } from '@pkg/agent/services/ConversationEventAppender';
import { SullaLogger } from '@pkg/agent/services/SullaLogger';
import type { AgentTranscriptRuntimePort } from '@pkg/agent/services/AgentTranscriptRuntime';
import type { ConversationEventAppender } from '@pkg/agent/services/ConversationEventAppender';

// risk: secret exposure — provider MCP aliases must hit the existing vault-argument log redaction policy.
it('normalizes MCP and server-prefixed provider names before redacting logged args', async() => {
  const home = await mkdtemp(path.join(tmpdir(), 'sulla-provider-log-'));
  const previousHome = process.env.SULLA_HOME_DIR;
  const updateActivity = vi.spyOn(ConversationHistoryModel, 'updateActivity').mockResolvedValue(undefined);
  const recordConversation = vi.spyOn(ConversationHistoryModel, 'recordConversation').mockResolvedValue(undefined as never);
  const getFileAssociations = vi.spyOn(ConversationHistoryModel, 'getFileAssociations').mockResolvedValue({ log_file: null });
  try {
    process.env.SULLA_HOME_DIR = home;
    const logger = new SullaLogger();
    logger.start({ id: 'provider-logs', type: 'graph', name: 'test', startedAt: new Date().toISOString() });
    expect(await logger.logToolCall('provider-logs', 'mcp__sulla-native__vault_set_credential', { value: 'SYNTHETIC_SECRET_ONE', safe: 'visible' }, 'result-one', 'call-one')).toBe(true);
    expect(await logger.logToolCall('provider-logs', 'github/vault_set_credential', { value: 'SYNTHETIC_SECRET_TWO', safe: 'visible' }, 'result-two', 'call-two')).toBe(true);

    const contents = await readFile(path.join(home, 'logs', 'conv_provider-logs.jsonl'), 'utf8');
    const events = contents.trim().split('\n').map(line => JSON.parse(line));
    expect(events).toEqual([
      expect.objectContaining({ toolName: 'mcp__sulla-native__vault_set_credential', args: { value: '[REDACTED]', safe: 'visible' }, result: 'result-one', toolCallId: 'call-one' }),
      expect.objectContaining({ toolName: 'github/vault_set_credential', args: { value: '[REDACTED]', safe: 'visible' }, result: 'result-two', toolCallId: 'call-two' }),
    ]);
    expect(contents).not.toContain('SYNTHETIC_SECRET_ONE');
    expect(contents).not.toContain('SYNTHETIC_SECRET_TWO');
    expect(getFileAssociations).not.toHaveBeenCalled();
  } finally {
    updateActivity.mockRestore();
    recordConversation.mockRestore();
    getFileAssociations.mockRestore();
    if (previousHome === undefined) delete process.env.SULLA_HOME_DIR;
    else process.env.SULLA_HOME_DIR = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

// risk: agent latency — tool logging must not wait on a Postgres association read.
it('returns false for an unknown association without waiting, but preserves start associations and append failures', async() => {
  const home = await mkdtemp(path.join(tmpdir(), 'sulla-provider-log-confirmation-'));
  const previousHome = process.env.SULLA_HOME_DIR;
  const updateActivity = vi.spyOn(ConversationHistoryModel, 'updateActivity').mockResolvedValue(undefined);
  const recordConversation = vi.spyOn(ConversationHistoryModel, 'recordConversation').mockResolvedValue(undefined as never);
  const getFileAssociations = vi.spyOn(ConversationHistoryModel, 'getFileAssociations').mockResolvedValue({ log_file: null });
  const loggerErrors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    process.env.SULLA_HOME_DIR = home;
    const appender: ConversationEventAppender = {
      append(filePath, contents) {
        if (filePath.endsWith('conv_write-fail.jsonl')) throw new Error('synthetic append failure');
        appendFileSync(filePath, contents, 'utf-8');
      },
    };
    const logger = new SullaLogger(appender);
    expect(await logger.logToolCall('no-association', 'exec', { command: 'echo safe' }, 'full result', 'call-no-association')).toBe(false);
    expect(getFileAssociations).toHaveBeenCalledWith('no-association');

    logger.start({ id: 'write-fail', type: 'graph', name: 'test', startedAt: new Date().toISOString() });
    expect(await logger.logToolCall('write-fail', 'exec', { command: 'echo safe' }, 'full result', 'call-write-fail')).toBe(false);

    logger.start({ id: 'associated', type: 'graph', name: 'test', startedAt: new Date().toISOString() });
    expect(await logger.logToolCall('associated', 'exec', { command: 'echo safe' }, 'full result', 'call-associated')).toBe(true);
    expect(getFileAssociations).toHaveBeenCalledTimes(1);
  } finally {
    loggerErrors.mockRestore();
    updateActivity.mockRestore();
    recordConversation.mockRestore();
    getFileAssociations.mockRestore();
    if (previousHome === undefined) delete process.env.SULLA_HOME_DIR;
    else process.env.SULLA_HOME_DIR = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

// risk: audit completeness — subconscious agent turns must reach JSONL without surfacing as chat history.
it('writes subconscious events to the transcript JSONL without creating history rows', async() => {
  const home = await mkdtemp(path.join(tmpdir(), 'sulla-subconscious-transcript-'));
  const previousHome = process.env.SULLA_HOME_DIR;
  const recordConversation = vi.spyOn(ConversationHistoryModel, 'recordConversation').mockResolvedValue(undefined as never);
  const updateActivity = vi.spyOn(ConversationHistoryModel, 'updateActivity').mockResolvedValue(undefined);
  try {
    process.env.SULLA_HOME_DIR = home;
    const logger = new SullaLogger();
    const visibleEvents = vi.fn();
    logger.on('conversation', visibleEvents);
    logger.start({ id: 'subconscious_memory-worker', type: 'graph', name: 'memory-worker', startedAt: new Date().toISOString() });
    expect(logger.log('subconscious_memory-worker', { ts: new Date().toISOString(), type: 'message', role: 'assistant', content: 'synthetic' })).toBe(true);

    const contents = await readFile(path.join(home, 'logs', 'conv_subconscious_memory-worker.jsonl'), 'utf8');
    expect(JSON.parse(contents.trim())).toMatchObject({ type: 'message', content: 'synthetic' });
    expect(recordConversation).not.toHaveBeenCalled();
    expect(updateActivity).not.toHaveBeenCalled();
    expect(visibleEvents).not.toHaveBeenCalled();
  } finally {
    recordConversation.mockRestore();
    updateActivity.mockRestore();
    if (previousHome === undefined) delete process.env.SULLA_HOME_DIR;
    else process.env.SULLA_HOME_DIR = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

// risk: missed live transcript rows — logger start and event appends must wake the durable writer with the JSONL path.
it('notifies the transcript writer after start and event JSONL appends', async() => {
  const home = await mkdtemp(path.join(tmpdir(), 'sulla-transcript-wakeup-'));
  const previousHome = process.env.SULLA_HOME_DIR;
  const recordConversation = vi.spyOn(ConversationHistoryModel, 'recordConversation').mockResolvedValue(undefined as never);
  const updateActivity = vi.spyOn(ConversationHistoryModel, 'updateActivity').mockResolvedValue(undefined);
  const runtime: AgentTranscriptRuntimePort = {
    notify: vi.fn(),
    cancel: vi.fn(),
    backfill: vi.fn().mockResolvedValue({ files: 0, lines: 0, inserted: 0, skipped: 0, malformed: 0, errors: 0 }),
    drainBeforeDelete: vi.fn().mockResolvedValue(undefined),
  };
  try {
    process.env.SULLA_HOME_DIR = home;
    const logger = new SullaLogger(new FileConversationEventAppender(), runtime);
    logger.start({ id: 'live-thread', type: 'graph', name: 'test', startedAt: new Date().toISOString() });
    expect(logger.log('live-thread', { ts: new Date().toISOString(), type: 'message', role: 'assistant', content: 'live' })).toBe(true);

    const logFile = path.join(home, 'logs', 'conv_live-thread.jsonl');
    expect(runtime.notify).toHaveBeenNthCalledWith(1, 'live-thread', logFile);
    expect(runtime.notify).toHaveBeenNthCalledWith(2, 'live-thread', logFile);
    expect((await readFile(logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line).type)).toEqual(['message']);
  } finally {
    recordConversation.mockRestore();
    updateActivity.mockRestore();
    if (previousHome === undefined) delete process.env.SULLA_HOME_DIR;
    else process.env.SULLA_HOME_DIR = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

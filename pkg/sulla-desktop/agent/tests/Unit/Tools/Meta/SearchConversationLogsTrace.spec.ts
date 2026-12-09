// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { ConversationHistoryModel } from '../../../../database/models/ConversationHistoryModel';
import { metaToolManifests } from '../../../../tools/meta/manifests';
import { SearchConversationLogsWorker } from '../../../../tools/meta/search_conversation_logs';
import { ToolRegistry } from '../../../../tools/registry';
import { toolDecisionPort, type ToolDecisionPort } from '../../../../tools/toolDecisionPort';
import * as sullaPaths from '../../../../utils/sullaPaths';

class ConversationLogsFixtureWorker extends SearchConversationLogsWorker {
  constructor(logsDir: string) {
    super({ resolveLogsDir: () => logsDir, getFileAssociations: async() => ({ log_file: null }) });
  }

  run(input: Record<string, unknown>) {
    return this._validatedCall(input);
  }
}

class ConversationLogsFixture {
  readonly logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-stall-trace-search-'));
  readonly worker = new ConversationLogsFixtureWorker(this.logsDir);

  writeThreadLog(threadId: string, rows: Array<Record<string, unknown> | string>): string {
    const logPath = path.join(this.logsDir, `conv_${ threadId }.jsonl`);
    fs.writeFileSync(logPath, `${ rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') }\n`);
    return logPath;
  }

  dispose(): void {
    fs.rmSync(this.logsDir, { recursive: true, force: true });
  }
}

function digest(label: string, length: 32 | 64 = 64): string {
  return createHash('sha256').update(label).digest('hex').slice(0, length);
}

function traceRecord(overrides: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = {
    eventId: digest('event-default', 64),
    threadId: 'thread_1_1',
    runId: digest('run-a'),
    ...overrides,
  };
  if (typeof row.eventId === 'string' && !/^[a-f0-9]{64}$/.test(row.eventId)) row.eventId = digest(row.eventId, 64);
  if (typeof row.threadId === 'string' && !/^[a-f0-9]{64}$/.test(row.threadId)) row.threadId = digest(row.threadId, 64);
  if (typeof row.runId === 'string' && !/^[a-f0-9]{64}$/.test(row.runId) && /^[a-z-]+$/.test(row.runId)) row.runId = digest(row.runId, 64);
  if (typeof row.callId === 'string' && !/^[a-f0-9]{64}$/.test(row.callId)) row.callId = digest(row.callId, 64);
  return {
    type: 'chat_stall_trace',
    schemaVersion: 1,
    ts: '2026-12-04T12:00:00.000Z',
    eventId: row.eventId,
    threadId: row.threadId,
    runId: row.runId,
    clientRunId: null,
    phase: 'model_activity',
    cliReceipt: 'unknown',
    providerAck: 'unknown',
    ...row,
  };
}

describe('search_conversation_logs matching lines', () => {
  it('returns a matching log line longer than 500 characters in full', async() => { // risk: data accuracy — diagnostics must not silently lose the remainder of a matching log line
    const fixture = new ConversationLogsFixture();
    const line = `prefix ${ 'x'.repeat(700) } needle suffix`;
    try {
      fixture.writeThreadLog('thread_1_1', [line]);
      const response = await fixture.worker.run({ thread_id: 'thread_1_1', keyword: 'needle' });

      expect(response.successBoolean).toBe(true);
      expect(response.responseString).toContain(`conv_thread_1_1.jsonl: ${ line }`);
      expect(response.responseString).toHaveLength(`1 matching line(s) for "needle":\nconv_thread_1_1.jsonl: ${ line }`.length);
    } finally {
      fixture.dispose();
    }
  });
});

describe('search_conversation_logs chat-stall trace mode', () => {
  it('dispatches through the registered worker with default I/O dependencies', async() => {
    // risk: data accuracy — registry construction must retain production I/O defaults without constructor overrides.
    const fixture = new ConversationLogsFixture();
    const resolveLogsDir = vi.spyOn(sullaPaths, 'resolveSullaLogsDir').mockReturnValue(fixture.logsDir);
    const getFileAssociations = vi.spyOn(ConversationHistoryModel, 'getFileAssociations').mockResolvedValue({ log_file: null });
    const decisions: ToolDecisionPort = {
      requiresApproval: async() => false,
      request: async() => { throw new Error('Read-only search should not request approval.'); },
    };
    const resolveDecisions = vi.spyOn(toolDecisionPort, 'resolve').mockReturnValue(decisions);
    try {
      fixture.writeThreadLog('thread_1_1', [traceRecord({ eventId: 'default-constructor-event' })]);
      const registry = new ToolRegistry();
      registry.registerManifests(metaToolManifests.filter(manifest => manifest.name === 'search_conversation_logs'));
      const worker = await registry.createToolForCategory('observation', 'search_conversation_logs');
      expect(worker).toBeInstanceOf(SearchConversationLogsWorker);

      const response = await worker.call({
        thread_id: 'thread_1_1',
        diagnostic_mode: 'chat_stall_trace',
      });

      expect(response.success).toBe(true);
      expect(resolveLogsDir).toHaveBeenCalledOnce();
      expect(getFileAssociations).toHaveBeenCalledOnce();
      expect(getFileAssociations).toHaveBeenCalledWith('thread_1_1');
      const result = JSON.parse(response.result as string);
      expect(result.mode).toBe('chat_stall_trace');
      expect(result.timeline).toHaveLength(1);
    } finally {
      resolveDecisions.mockRestore();
      getFileAssociations.mockRestore();
      resolveLogsDir.mockRestore();
      fixture.dispose();
    }
  });

  it('finds multiple yellow episodes and correlates safe run/call lifecycle metadata', async() => {
    // risk: privacy/data accuracy — only validated trace fields may escape; episodes and parallel calls must remain attributable.
    const fixture = new ConversationLogsFixture();
    try {
      fixture.writeThreadLog('thread_1_1', [
        traceRecord({
          eventId: 'runtime-start', phase: 'runtime_exec_started', source: 'runtime_exec', provider: 'cursor', status: 'started',
          ts: '2026-12-04T11:59:57.000Z',
        }),
        traceRecord({
          eventId: 'runtime-failed', phase: 'runtime_exec_exit', source: 'runtime_exec', provider: 'opencode', status: 'failed', success: false,
          ts: '2026-12-04T11:59:58.000Z',
        }),
        traceRecord({ eventId: 'spoof-runtime-source', phase: 'runtime_exec_exit', source: 'unknown', provider: 'cursor', status: 'failed' }),
        traceRecord({
          eventId: 'process-start', phase: 'process_started', source: 'unknown', provider: 'codex', status: 'started',
          ts: '2026-12-04T11:59:59.000Z',
        }),
        traceRecord({
          eventId: 'run-a-enter', phase: 'stall_enter', indicator: 'bubble', transition: 'entered',
          quietMs: 60_000, lastActivityAt: Date.parse('2026-12-04T11:59:00.000Z'),
        }),
        traceRecord({
          eventId: 'call-b-receipt', phase: 'cli_receipt', callId: 'call-b', cliReceipt: 'observed', providerAck: 'unknown',
          ts: '2026-12-04T12:00:03.000Z',
        }),
        traceRecord({ eventId: 'call-a-result-sent', phase: 'result_sent', callId: 'call-a', ts: '2026-12-04T12:00:03.500Z' }),
        traceRecord({ eventId: 'call-a-start', phase: 'tool_started', callId: 'call-a', ts: '2026-12-04T12:00:01.000Z' }),
        traceRecord({
          eventId: 'run-b-enter', runId: 'run-b', phase: 'stall_enter', indicator: 'glow', transition: 'entered',
          quietMs: 75_000, ts: '2026-12-04T12:01:00.000Z',
        }),
        traceRecord({
          eventId: 'run-b-clear', runId: 'run-b', phase: 'stall_clear', indicator: 'glow', transition: 'cleared',
          ts: '2026-12-04T12:01:05.000Z',
        }),
        traceRecord({
          eventId: 'run-a-clear', phase: 'stall_clear', indicator: 'bubble', transition: 'cleared', ts: '2026-12-04T12:00:04.000Z',
        }),
        traceRecord({ eventId: 'call-b-start', phase: 'tool_started', callId: 'call-b', ts: '2026-12-04T12:00:02.000Z' }),
        { type: 'tool_result', prompt: 'CANARY_PROMPT', arguments: 'CANARY_ARGUMENTS', result: 'CANARY_RESULT' },
        traceRecord({ eventId: 'spoof-payload', prompt: 'CANARY_PROMPT', arguments: 'CANARY_ARGUMENTS', result: 'CANARY_RESULT' }),
        traceRecord({ eventId: 'spoof-label', toolLabel: 'CANARY_TOOL_LABEL' }),
        traceRecord({ eventId: 'spoof-ack', phase: 'cli_receipt', callId: 'call-b', cliReceipt: 'observed', providerAck: 'observed' }),
        traceRecord({ eventId: 'spoof-thread', threadId: 'thread_2_2' }),
        traceRecord({ eventId: 'spoof-id', runId: 'run/unsafe' }),
        '{"type":"chat_stall_trace","schemaVersion":1,"prompt":"CANARY_MALFORMED"',
      ]);

      const result = await fixture.worker.run({ thread_id: 'thread_1_1', diagnostic_mode: 'chat_stall_trace' });
      expect(result.successBoolean).toBe(true);
      const diagnostic = JSON.parse(result.responseString);
      expect(diagnostic.mode).toBe('chat_stall_trace');
      expect(diagnostic.episodes).toEqual([
        expect.objectContaining({ eventId: digest('run-a-enter', 64), runId: digest('run-a'), indicator: 'bubble', clearEventId: digest('run-a-clear', 64) }),
        expect.objectContaining({ eventId: digest('run-b-enter', 64), runId: digest('run-b'), indicator: 'glow', clearEventId: digest('run-b-clear', 64) }),
      ]);
      expect(diagnostic.timeline.map((event: any) => event.eventId)).toEqual([
        digest('runtime-start', 64), digest('runtime-failed', 64), digest('process-start', 64), digest('run-a-enter', 64), digest('call-a-start', 64), digest('call-b-start', 64), digest('call-b-receipt', 64),
        digest('call-a-result-sent', 64), digest('run-a-clear', 64), digest('run-b-enter', 64), digest('run-b-clear', 64),
      ]);
      expect(diagnostic.timeline.slice(0, 2)).toEqual([
        expect.objectContaining({ phase: 'runtime_exec_started', source: 'runtime_exec', provider: 'cursor', status: 'started' }),
        expect.objectContaining({ phase: 'runtime_exec_exit', source: 'runtime_exec', provider: 'opencode', status: 'failed', success: false }),
      ]);
      expect(diagnostic.timeline.slice(0, 2).every((event: any) => event.phase !== 'process_started' && event.phase !== 'process_exit')).toBe(true);
      const processStarted = diagnostic.timeline.find((event: any) => event.phase === 'process_started');
      expect(processStarted).toMatchObject({ phase: 'process_started', source: 'unknown', provider: 'codex', status: 'started' });
      expect(processStarted).toMatchObject({ cliReceipt: 'unknown', providerAck: 'unknown' });
      const cliReceipt = diagnostic.timeline.find((event: any) => event.eventId === digest('call-b-receipt', 64));
      expect(cliReceipt).toMatchObject({
        callId: digest('call-b'), phase: 'cli_receipt', cliReceipt: 'observed', providerAck: 'unknown',
      });
      expect(Object.keys(cliReceipt).sort()).toEqual([
        'callId', 'cliReceipt', 'clientRunId', 'eventId', 'phase', 'providerAck', 'runId', 'threadId', 'ts',
      ]);
      expect(diagnostic.timeline.every((event: any) => event.threadId === digest('thread_1_1', 64))).toBe(true);
      expect(diagnostic.timeline.some((event: any) => 'toolLabel' in event || 'prompt' in event || 'arguments' in event || 'result' in event)).toBe(false);
      expect(result.responseString).not.toMatch(/CANARY_/);
      expect(result.responseString).not.toContain('thread_1_1');
      expect(diagnostic.timeline.every((event: any) => [event.threadId, event.eventId, event.runId, event.callId]
        .filter((id: unknown) => id !== undefined && id !== null)
        .every((id: unknown) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)))).toBe(true);
    } finally {
      fixture.dispose();
    }
  });

  it('discovers a call by keyword using projected metadata only', async() => {
    // risk: privacy — keyword matching must never search prompt, arguments, result, or malformed source rows.
    const fixture = new ConversationLogsFixture();
    try {
      fixture.writeThreadLog('thread_1_1', [
        traceRecord({ eventId: 'call-target', phase: 'executor_completed', callId: 'call-target' }),
        traceRecord({ eventId: 'payload-only', phase: 'model_activity', prompt: 'CANARY_LOOKUP' }),
      ]);

      const found = await fixture.worker.run({ thread_id: 'thread_1_1', diagnostic_mode: 'chat_stall_trace', keyword: 'call-target' });
      const foundByRun = await fixture.worker.run({ thread_id: 'thread_1_1', diagnostic_mode: 'chat_stall_trace', keyword: 'run-a' });
      const noPayloadMatch = await fixture.worker.run({ thread_id: 'thread_1_1', diagnostic_mode: 'chat_stall_trace', keyword: 'CANARY_LOOKUP' });
      expect(JSON.parse(found.responseString).timeline).toEqual([
        expect.objectContaining({ eventId: digest('call-target', 64), callId: digest('call-target'), phase: 'executor_completed' }),
      ]);
      expect(JSON.parse(foundByRun.responseString).timeline).toEqual([
        expect.objectContaining({ eventId: digest('call-target', 64), runId: digest('run-a'), callId: digest('call-target') }),
      ]);
      expect(noPayloadMatch.responseString).toContain('No chat stall trace records matched');
      expect(noPayloadMatch.responseString).not.toContain('CANARY_LOOKUP');
    } finally {
      fixture.dispose();
    }
  });

  it('scans multiple thread JSONL files when no thread filter is supplied', async() => {
    // risk: coverage — episodes from separate past threads must remain discoverable through the same bounded recency scan.
    const fixture = new ConversationLogsFixture();
    try {
      fixture.writeThreadLog('thread_1_1', [
        traceRecord({ eventId: 'thread-a-enter', phase: 'stall_enter', indicator: 'bubble', transition: 'entered' }),
      ]);
      fixture.writeThreadLog('thread_2_2', [traceRecord({
        eventId: 'thread-b-enter', threadId: 'thread_2_2', runId: 'run-b', phase: 'stall_enter', indicator: 'glow', transition: 'entered',
        ts: '2026-12-04T12:01:00.000Z',
      })]);

      const result = await fixture.worker.run({ diagnostic_mode: 'chat_stall_trace' });
      const diagnostic = JSON.parse(result.responseString);
      expect(diagnostic.episodes).toHaveLength(2);
      expect(diagnostic.episodes.map((episode: any) => episode.threadId).sort()).toEqual([
        digest('thread_1_1', 64), digest('thread_2_2', 64),
      ]);
    } finally {
      fixture.dispose();
    }
  });

  it('binds UUID-backed JSONL filenames using case-preserving canonical identities', async() => {
    // risk: attribution — logger filename sanitization preserves UUID case, so the stored thread digest must hash that exact canonical identity.
    const fixture = new ConversationLogsFixture();
    const uuid = '550E8400-E29B-41D4-A716-446655440000';
    try {
      fixture.writeThreadLog(uuid, [traceRecord({
        eventId: 'uuid-enter', threadId: uuid, phase: 'stall_enter', indicator: 'bubble', transition: 'entered',
      })]);

      const result = await fixture.worker.run({ thread_id: uuid, diagnostic_mode: 'chat_stall_trace' });
      const diagnostic = JSON.parse(result.responseString);
      expect(diagnostic.timeline).toEqual([
        expect.objectContaining({ threadId: digest(uuid, 64), eventId: digest('uuid-enter', 64) }),
      ]);
      expect(result.responseString).not.toContain(uuid);
    } finally {
      fixture.dispose();
    }
  });

  it('allows unknown run/call IDs to remain absent while retaining required digested thread/event IDs', async() => {
    // risk: privacy — unknown identifiers must stay absent rather than being reconstructed or replaced with raw IDs.
    const fixture = new ConversationLogsFixture();
    try {
      const row = traceRecord({ eventId: 'unknown-run', phase: 'stall_enter', indicator: 'glow', transition: 'entered' });
      delete row.runId;
      delete row.clientRunId;
      delete row.callId;
      fixture.writeThreadLog('thread_1_1', [row]);

      const result = await fixture.worker.run({ thread_id: 'thread_1_1', diagnostic_mode: 'chat_stall_trace' });
      const diagnostic = JSON.parse(result.responseString);
      expect(diagnostic.episodes).toEqual([
        expect.objectContaining({ eventId: digest('unknown-run'), threadId: digest('thread_1_1'), indicator: 'glow' }),
      ]);
      expect(diagnostic.episodes[0]).not.toHaveProperty('runId');
      expect(diagnostic.episodes[0]).not.toHaveProperty('clientRunId');
    } finally {
      fixture.dispose();
    }
  });

  it('leaves ordinary unfiltered log search behavior unchanged', async() => {
    // risk: compatibility — opting into diagnostics must be explicit and must not change existing Conversation Reader results.
    const fixture = new ConversationLogsFixture();
    try {
      const rawLine = JSON.stringify({ type: 'ordinary_message', content: 'CANARY_ORDINARY_SEARCH' });
      fixture.writeThreadLog('thread_1_1', [rawLine]);
      const result = await fixture.worker.run({ thread_id: 'thread_1_1' });
      expect(result.successBoolean).toBe(true);
      expect(result.responseString).toContain(rawLine);
    } finally {
      fixture.dispose();
    }
  });
});

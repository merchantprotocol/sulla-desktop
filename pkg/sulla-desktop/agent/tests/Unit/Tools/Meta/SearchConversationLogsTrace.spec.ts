// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import {
  AgentTranscriptQueryRepository,
  type AgentTranscriptEvent,
  type AgentTranscriptThreadActivity,
} from '../../../../database/models/AgentTranscriptQueryRepository';
import type {
  ConversationMessageHit,
  ConversationMessageQueryRepository,
  ConversationMessageRecord,
} from '../../../../database/models/ConversationMessageQueryRepository';
import { metaToolManifests } from '../../../../tools/meta/manifests';
import { SearchConversationLogsWorker } from '../../../../tools/meta/search_conversation_logs';
import { ToolRegistry } from '../../../../tools/registry';
import { toolDecisionPort, type ToolDecisionPort } from '../../../../tools/toolDecisionPort';

class InMemoryTranscriptQueryRepository {
  private nextId = 1;
  private readonly rows: AgentTranscriptEvent[] = [];

  add(threadId: string, rows: Array<Record<string, unknown> | string>): void {
    for (const row of rows) {
      const parsed = typeof row === 'string'
        ? (() => { try { return JSON.parse(row) as Record<string, unknown> } catch { return { raw: row } } })()
        : row;
      const id = String(this.nextId++);
      this.rows.push({
        id,
        threadId,
        eventType: typeof parsed.type === 'string' ? parsed.type : 'message',
        role:      typeof parsed.role === 'string' ? parsed.role : null,
        eventAt:   typeof parsed.ts === 'string' ? parsed.ts : '2026-12-04T12:00:00.000Z',
        agentId:   null,
        jobId:     null,
        taskIndex: null,
        event:     parsed,
      });
    }
  }

  async listThreadEvents(threadId: string, options: { limit?: number; fromEnd?: boolean } = {}): Promise<AgentTranscriptEvent[]> {
    const matches = this.rows.filter(row => row.threadId === threadId);
    if (!options.limit || matches.length <= options.limit) return matches;
    return options.fromEnd ? matches.slice(-options.limit) : matches.slice(0, options.limit);
  }

  async searchEvents(options: { keyword: string; threadId?: string; sinceMs?: number; limit?: number }): Promise<AgentTranscriptEvent[]> {
    const kw = options.keyword.toLowerCase();
    const matches = this.rows.filter(row => {
      if (options.threadId && row.threadId !== options.threadId) return false;
      if (options.sinceMs !== undefined && row.eventAt && Date.parse(row.eventAt) < options.sinceMs) return false;
      return JSON.stringify(row.event ?? {}).toLowerCase().includes(kw);
    });
    return options.limit ? matches.slice(0, options.limit) : matches;
  }

  async listRecentThreads(options: { sinceMs?: number; limit?: number } = {}): Promise<{ threads: AgentTranscriptThreadActivity[]; scanCapped: boolean }> {
    const byThread = new Map<string, AgentTranscriptThreadActivity>();
    for (const row of this.rows) {
      if (options.sinceMs !== undefined && row.eventAt && Date.parse(row.eventAt) < options.sinceMs) continue;
      const existing = byThread.get(row.threadId);
      if (existing) {
        existing.eventCount += 1;
        existing.lastEventAt = row.eventAt;
      } else {
        byThread.set(row.threadId, { threadId: row.threadId, lastEventAt: row.eventAt, eventCount: 1 });
      }
    }
    const threads = [...byThread.values()];
    return { threads: options.limit ? threads.slice(0, options.limit) : threads, scanCapped: false };
  }

  async listEventsByType(eventType: string, options: { threadId?: string; sinceMs?: number } = {}): Promise<AgentTranscriptEvent[]> {
    return this.rows.filter(row => {
      if (row.eventType !== eventType) return false;
      if (options.threadId && row.threadId !== options.threadId) return false;
      if (options.sinceMs !== undefined && row.eventAt && Date.parse(row.eventAt) < options.sinceMs) return false;
      return true;
    });
  }
}

class EmptyChatMessagesRepository {
  async relatedIds(id: string): Promise<string[]> { return [id] }
  async listByConversation(): Promise<ConversationMessageRecord[]> { return [] }
  async searchContent(): Promise<ConversationMessageHit[]> { return [] }
}

class ConversationLogsFixtureWorker extends SearchConversationLogsWorker {
  constructor(transcript: InMemoryTranscriptQueryRepository) {
    super(
      transcript as unknown as AgentTranscriptQueryRepository,
      new EmptyChatMessagesRepository() as unknown as ConversationMessageQueryRepository,
    );
  }

  run(input: Record<string, unknown>) {
    return this._validatedCall(input);
  }
}

class ConversationLogsFixture {
  readonly transcript = new InMemoryTranscriptQueryRepository();
  readonly worker = new ConversationLogsFixtureWorker(this.transcript);

  writeThreadLog(threadId: string, rows: Array<Record<string, unknown> | string>): void {
    this.transcript.add(threadId, rows);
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

describe('search_conversation_logs matching events', () => {
  it('returns a matching event longer than 500 characters in full', async() => { // risk: data accuracy — diagnostics must not silently lose the remainder of a matching event
    const fixture = new ConversationLogsFixture();
    const line = `prefix ${ 'x'.repeat(700) } needle suffix`;
    fixture.writeThreadLog('thread_1_1', [{ type: 'message', content: line }]);
    const response = await fixture.worker.run({ thread_id: 'thread_1_1', keyword: 'needle' });

    expect(response.successBoolean).toBe(true);
    expect(response.responseString).toContain('1 matching event(s) for "needle":');
    expect(response.responseString).toContain(line);
  });

  it('returns every matching event when no limit is supplied', async() => { // risk: data accuracy — an omitted limit must not silently discard matches after row 200
    const fixture = new ConversationLogsFixture();
    const rows = Array.from({ length: 205 }, (_, index) => ({ type: 'message', content: `needle-${ index }` }));
    fixture.writeThreadLog('thread_1_1', rows);
    const response = await fixture.worker.run({ thread_id: 'thread_1_1', keyword: 'needle' });

    expect(response.successBoolean).toBe(true);
    expect(response.responseString.split('\n')).toHaveLength(206);
    expect(response.responseString).toContain('205 matching event(s)');
    expect(response.responseString).toContain('needle-204');
  });

  it('returns exactly the caller-supplied number of matching events', async() => { // risk: data accuracy — explicit caller limits remain honored without an implicit default cap
    const fixture = new ConversationLogsFixture();
    const rows = Array.from({ length: 260 }, (_, index) => ({ type: 'message', content: `needle-${ index }` }));
    fixture.writeThreadLog('thread_1_1', rows);
    const response = await fixture.worker.run({ thread_id: 'thread_1_1', keyword: 'needle', limit: 250 });

    expect(response.successBoolean).toBe(true);
    expect(response.responseString.split('\n')).toHaveLength(251);
    expect(response.responseString).toContain('250 matching event(s)');
    expect(response.responseString).toContain('needle-249');
    expect(response.responseString).not.toContain('needle-250');
  });

  it('lists and searches more than 500 candidate threads when no limit is supplied', async() => { // risk: data accuracy — scanning must not silently skip an older conversation thread
    const fixture = new ConversationLogsFixture();
    for (let index = 0; index < 501; index++) {
      const threadId = index === 500 ? 'thread_1_1' : `thread-scan-${ index }`;
      if (index === 500) {
        fixture.writeThreadLog(threadId, [
          { type: 'message', content: 'needle-old-match' },
          traceRecord({ eventId: 'older-match' }),
        ]);
      } else {
        fixture.writeThreadLog(threadId, [{ type: 'message', content: 'unmatched' }]);
      }
    }

    const listing = await fixture.worker.run({});
    const limitedListing = await fixture.worker.run({ limit: 3 });
    const search = await fixture.worker.run({ keyword: 'needle' });
    const trace = await fixture.worker.run({ diagnostic_mode: 'chat_stall_trace' });

    expect(listing.responseString).toContain('501 thread(s) with conversation activity in the recency window:');
    expect(listing.responseString).toContain('thread_1_1');
    expect(limitedListing.responseString.split('\n')).toHaveLength(4);
    expect(search.responseString).toContain('thread_1_1');
    expect(search.responseString).toContain('needle-old-match');
    expect(JSON.parse(trace.responseString).timeline).toEqual([
      expect.objectContaining({ eventId: digest('older-match', 64) }),
    ]);
  });
});

describe('search_conversation_logs chat-stall trace mode', () => {
  it('dispatches through the registered worker with default I/O dependencies', async() => {
    // risk: data accuracy — registry construction must retain production I/O defaults without constructor overrides.
    const listEventsByType = vi.spyOn(AgentTranscriptQueryRepository.prototype, 'listEventsByType').mockResolvedValue([
      {
        id: '1',
        threadId: 'thread_1_1',
        eventType: 'chat_stall_trace',
        role: null,
        eventAt: '2026-12-04T12:00:00.000Z',
        agentId: null,
        jobId: null,
        taskIndex: null,
        event: traceRecord({ eventId: 'default-constructor-event' }),
      },
    ]);
    const decisions: ToolDecisionPort = {
      requiresApproval: async() => false,
      request: async() => { throw new Error('Read-only search should not request approval.'); },
    };
    const resolveDecisions = vi.spyOn(toolDecisionPort, 'resolve').mockReturnValue(decisions);
    try {
      const registry = new ToolRegistry();
      registry.registerManifests(metaToolManifests.filter(manifest => manifest.name === 'search_conversation_logs'));
      const worker = await registry.createToolForCategory('observation', 'search_conversation_logs');
      expect(worker).toBeInstanceOf(SearchConversationLogsWorker);

      const response = await worker.call({
        thread_id: 'thread_1_1',
        diagnostic_mode: 'chat_stall_trace',
      });

      expect(response.success).toBe(true);
      expect(listEventsByType).toHaveBeenCalledWith('chat_stall_trace', expect.objectContaining({ threadId: 'thread_1_1' }));
      const result = JSON.parse(response.result as string);
      expect(result.mode).toBe('chat_stall_trace');
      expect(result.timeline).toHaveLength(1);
    } finally {
      resolveDecisions.mockRestore();
      listEventsByType.mockRestore();
    }
  });

  it('finds multiple yellow episodes and correlates safe run/call lifecycle metadata', async() => {
    // risk: privacy/data accuracy — only validated trace fields may escape; episodes and parallel calls must remain attributable.
    const fixture = new ConversationLogsFixture();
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
  });

  it('discovers a call by keyword using projected metadata only', async() => {
    // risk: privacy — keyword matching must never search prompt, arguments, result, or malformed source rows.
    const fixture = new ConversationLogsFixture();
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
  });

  it('scans multiple stored threads when no thread filter is supplied', async() => {
    // risk: coverage — episodes from separate past threads must remain discoverable through the same bounded recency scan.
    const fixture = new ConversationLogsFixture();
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
  });

  it('returns all trace events by default and exactly the caller-selected number when limited', async() => { // risk: data accuracy — trace history must remain complete unless the caller chooses a result limit
    const fixture = new ConversationLogsFixture();
    fixture.writeThreadLog('thread_1_1', Array.from({ length: 205 }, (_, index) => traceRecord({ eventId: `trace-${ index }` })));

    const all = await fixture.worker.run({ thread_id: 'thread_1_1', diagnostic_mode: 'chat_stall_trace' });
    const limited = await fixture.worker.run({ thread_id: 'thread_1_1', diagnostic_mode: 'chat_stall_trace', limit: 7 });

    expect(JSON.parse(all.responseString).timeline).toHaveLength(205);
    expect(JSON.parse(limited.responseString).timeline).toHaveLength(7);
  });

  it('binds UUID-backed threads using case-preserving canonical identities', async() => {
    // risk: attribution — stored thread digests must hash the exact canonical UUID identity.
    const fixture = new ConversationLogsFixture();
    const uuid = '550E8400-E29B-41D4-A716-446655440000';
    fixture.writeThreadLog(uuid, [traceRecord({
      eventId: 'uuid-enter', threadId: uuid, phase: 'stall_enter', indicator: 'bubble', transition: 'entered',
    })]);

    const result = await fixture.worker.run({ thread_id: uuid, diagnostic_mode: 'chat_stall_trace' });
    const diagnostic = JSON.parse(result.responseString);
    expect(diagnostic.timeline).toEqual([
      expect.objectContaining({ threadId: digest(uuid, 64), eventId: digest('uuid-enter', 64) }),
    ]);
    expect(result.responseString).not.toContain(uuid);
  });

  it('allows unknown run/call IDs to remain absent while retaining required digested thread/event IDs', async() => {
    // risk: privacy — unknown identifiers must stay absent rather than being reconstructed or replaced with raw IDs.
    const fixture = new ConversationLogsFixture();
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
  });

  it('leaves ordinary unfiltered event search behavior unchanged', async() => {
    // risk: compatibility — opting into diagnostics must be explicit and must not change existing Conversation Reader results.
    const fixture = new ConversationLogsFixture();
    const event = { type: 'ordinary_message', content: 'CANARY_ORDINARY_SEARCH' };
    fixture.writeThreadLog('thread_1_1', [event]);
    const result = await fixture.worker.run({ thread_id: 'thread_1_1' });
    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain(JSON.stringify(event));
  });
});

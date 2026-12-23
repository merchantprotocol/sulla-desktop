// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, expect, it, vi } from 'vitest';

import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { SullaLogger, type ConversationEvent } from '@pkg/agent/services/SullaLogger';
import type { AgentTranscriptRuntimePort } from '@pkg/agent/services/AgentTranscriptRuntime';
import { AgentTranscriptWalletSeal, type SealedTranscriptEvent } from '@pkg/agent/services/AgentTranscriptWalletSeal';

class MemoryTranscriptRuntime implements AgentTranscriptRuntimePort {
  readonly accepted: Array<{ threadId: string; event: ConversationEvent }> = [];
  readonly refuseThreads = new Set<string>();
  private readonly walletSeal = new AgentTranscriptWalletSeal();

  seal(threadId: string, event: Record<string, unknown>): SealedTranscriptEvent {
    return this.walletSeal.seal(threadId, event);
  }

  accept(threadId: string, sealed: SealedTranscriptEvent): 'queued' | 'excluded' | 'refused' {
    if (!sealed.event) return 'excluded';
    if (this.refuseThreads.has(threadId)) return 'refused';
    this.accepted.push({ threadId, event: sealed.event as ConversationEvent });
    return 'queued';
  }

  async flushThread(): Promise<boolean> { return true }
  async flushAll(): Promise<boolean> { return true }
  forgetPromptState(): void {}
  async backfill() { return { files: 0, lines: 0, inserted: 0, skipped: 0, malformed: 0, errors: 0 } }
}

afterEach(() => vi.restoreAllMocks());

// risk: secret exposure — provider MCP aliases must hit the existing vault-argument log redaction policy.
it('normalizes MCP and server-prefixed provider names before redacting logged args', async() => {
  vi.spyOn(ConversationHistoryModel, 'updateActivity').mockResolvedValue(undefined);
  vi.spyOn(ConversationHistoryModel, 'recordConversation').mockResolvedValue(undefined as never);
  const runtime = new MemoryTranscriptRuntime();
  const logger = new SullaLogger(runtime);

  logger.start({ id: 'provider-logs', type: 'graph', name: 'test', startedAt: new Date().toISOString() });
  expect(await logger.logToolCall('provider-logs', 'mcp__sulla-native__vault_set_credential', { value: 'SYNTHETIC_SECRET_ONE', safe: 'visible' }, 'result-one', 'call-one')).toBe(true);
  expect(await logger.logToolCall('provider-logs', 'github/vault_set_credential', { value: 'SYNTHETIC_SECRET_TWO', safe: 'visible' }, 'result-two', 'call-two')).toBe(true);

  const events = runtime.accepted.map(entry => entry.event);
  expect(events).toEqual([
    expect.objectContaining({ toolName: 'mcp__sulla-native__vault_set_credential', args: { value: '[REDACTED]', safe: 'visible' }, result: 'result-one', toolCallId: 'call-one' }),
    expect.objectContaining({ toolName: 'github/vault_set_credential', args: { value: '[REDACTED]', safe: 'visible' }, result: 'result-two', toolCallId: 'call-two' }),
  ]);
  const serialized = JSON.stringify(events);
  expect(serialized).not.toContain('SYNTHETIC_SECRET_ONE');
  expect(serialized).not.toContain('SYNTHETIC_SECRET_TWO');
});

// risk: agent latency — tool logging reports transcript acceptance without blocking on history reads.
it('returns false when the transcript runtime is absent or refuses the write, and true when queued', async() => {
  vi.spyOn(ConversationHistoryModel, 'updateActivity').mockResolvedValue(undefined);
  vi.spyOn(ConversationHistoryModel, 'recordConversation').mockResolvedValue(undefined as never);

  const detachedLogger = new SullaLogger();
  expect(await detachedLogger.logToolCall('no-runtime', 'exec', { command: 'echo safe' }, 'full result', 'call-no-runtime')).toBe(false);

  const runtime = new MemoryTranscriptRuntime();
  runtime.refuseThreads.add('write-fail');
  const logger = new SullaLogger(runtime);
  expect(await logger.logToolCall('write-fail', 'exec', { command: 'echo safe' }, 'full result', 'call-write-fail')).toBe(false);
  expect(await logger.logToolCall('associated', 'exec', { command: 'echo safe' }, 'full result', 'call-associated')).toBe(true);
});

// risk: audit completeness — subconscious agent turns must reach the transcript without surfacing as chat history.
it('writes subconscious events to the transcript without creating history rows', () => {
  const recordConversation = vi.spyOn(ConversationHistoryModel, 'recordConversation').mockResolvedValue(undefined as never);
  const updateActivity = vi.spyOn(ConversationHistoryModel, 'updateActivity').mockResolvedValue(undefined);
  const runtime = new MemoryTranscriptRuntime();
  const logger = new SullaLogger(runtime);
  const visibleEvents = vi.fn();
  logger.on('conversation', visibleEvents);

  logger.start({ id: 'subconscious_memory-worker', type: 'graph', name: 'memory-worker', startedAt: new Date().toISOString() });
  expect(logger.log('subconscious_memory-worker', { ts: new Date().toISOString(), type: 'message', role: 'assistant', content: 'synthetic' })).toBe(true);

  expect(runtime.accepted).toEqual([
    expect.objectContaining({
      threadId: 'subconscious_memory-worker',
      event: expect.objectContaining({ type: 'message', content: 'synthetic' }),
    }),
  ]);
  expect(recordConversation).not.toHaveBeenCalled();
  expect(updateActivity).not.toHaveBeenCalled();
  expect(visibleEvents).not.toHaveBeenCalled();
});

// risk: missed live transcript rows — logged events must seal and forward to the transcript runtime.
it('forwards sealed conversation events to the transcript runtime', () => {
  vi.spyOn(ConversationHistoryModel, 'recordConversation').mockResolvedValue(undefined as never);
  vi.spyOn(ConversationHistoryModel, 'updateActivity').mockResolvedValue(undefined);
  const runtime = new MemoryTranscriptRuntime();
  const acceptSpy = vi.spyOn(runtime, 'accept');
  const logger = new SullaLogger(runtime);

  logger.start({ id: 'live-thread', type: 'graph', name: 'test', startedAt: new Date().toISOString() });
  expect(logger.log('live-thread', { ts: new Date().toISOString(), type: 'message', role: 'assistant', content: 'live' })).toBe(true);

  expect(acceptSpy).toHaveBeenCalledTimes(1);
  expect(runtime.accepted.map(entry => entry.event.type)).toEqual(['message']);
});

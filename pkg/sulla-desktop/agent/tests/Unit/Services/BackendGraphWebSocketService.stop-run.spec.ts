// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatRunStateIpcController } from '@pkg/main/chatRunStateIpc';
import { AgentReadinessStatus } from '@pkg/shared/agentReadinessStatus';
import { GraphRegistry } from '../../../services/GraphRegistry';
import { SullaLogger } from '../../../services/SullaLogger';
import type { ConversationEventAppender } from '../../../services/ConversationEventAppender';

const stopLoggerRef = vi.hoisted(() => ({ current: null as any, useActualLogger: false }));

vi.mock('../../../services/ConversationLogger', async() => {
  const actual = await vi.importActual<typeof import('../../../services/ConversationLogger')>('../../../services/ConversationLogger');
  return {
    ...actual,
    getConversationLogger: () => stopLoggerRef.useActualLogger ? actual.getConversationLogger() : stopLoggerRef.current,
  };
});
vi.mock('../../../utils/sullaPaths', () => ({ resolveSullaLogsDir: () => '/tmp/sulla-chat-stall-stop-unit-logs' }));

vi.mock('../../../tools/agents/jobRegistry', async() => {
  const actual = await vi.importActual<typeof import('../../../tools/agents/jobRegistry')>('../../../tools/agents/jobRegistry');
  return {
    ...actual,
    getJobsForParentThread: vi.fn(async() => [{ jobId: 'child-job', status: 'running' }]),
    abortJob: vi.fn(),
  };
});

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

class DeferredConversationAppender implements ConversationEventAppender {
  readonly writes: Array<{ path: string; contents: string }> = [];
  private readonly completions: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  private readonly waiters: Array<{ count: number; resolve: () => void }> = [];

  constructor(private readonly onWrite: () => void = () => undefined) {}

  append(): void {}

  appendDiagnostic(filePath: string, contents: string): Promise<void> {
    this.onWrite();
    this.writes.push({ path: filePath, contents });
    this.notifyWaiters();
    return new Promise((resolve, reject) => this.completions.push({ resolve, reject }));
  }

  waitForCallCount(count: number): Promise<void> {
    if (this.writes.length >= count) return Promise.resolve();
    return new Promise(resolve => this.waiters.push({ count, resolve }));
  }

  resolveWrite(index: number): void { this.completions[index]?.resolve() }
  rejectWrite(index: number, error: Error): void { this.completions[index]?.reject(error) }

  private notifyWaiters(): void {
    for (let index = this.waiters.length - 1; index >= 0; index--) {
      const waiter = this.waiters[index]!;
      if (this.writes.length >= waiter.count) {
        this.waiters.splice(index, 1);
        waiter.resolve();
      }
    }
  }
}

afterEach(() => {
  stopLoggerRef.current = null;
  stopLoggerRef.useActualLogger = false;
  vi.restoreAllMocks();
});

describe('BackendGraphWebSocketService stop_run scope', () => {
  it('aborts only the parent thread run and does not stop delegated jobs', async() => {
    // risk: lifecycle — stopping a chat must not cascade into delegated workers.
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const { abortJob } = await import('../../../tools/agents/jobRegistry');
    const parentAbort = new AbortController();
    const service = Object.create(BackendGraphWebSocketService.prototype) as any;
    service.activeAborts = new Map([['desktop|parent-thread', { abort: () => parentAbort.abort() }]]);

    await service.handleChannelMessage('desktop', 'sulla-desktop', { type: 'stop_run', data: { threadId: 'parent-thread' } });

    expect(parentAbort.signal.aborted).toBe(true);
    expect(abortJob).not.toHaveBeenCalled();
  });

  it('ignores a stale relay stop at the execution boundary', async() => {
    // risk: a delayed remote command must never abort the next run.
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const current = new AbortController();
    const service = Object.create(BackendGraphWebSocketService.prototype) as any;
    service.relayRuns = new Map([['relay-thread', { id: 'next', controller: new AbortController() }]]);
    service.activeAborts = new Map([['mobile-relay|relay-thread', { abort: () => current.abort() }]]);
    await service.handleChannelMessage('mobile-relay', 'sulla-desktop', { type: 'stop_run', data: { threadId: 'relay-thread', relayRunId: 'stale' } });
    expect(current.signal.aborted).toBe(false);
    await service.handleChannelMessage('mobile-relay', 'sulla-desktop', { type: 'stop_run', data: { threadId: 'relay-thread', relayRunId: 'next' } });
    expect(current.signal.aborted).toBe(true);
  });

  it('does not synchronously touch disk before a cold Stop aborts', async() => {
    // risk: cancellation — constructing the diagnostics logger on a first Stop must not delay abort on filesystem I/O.
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    stopLoggerRef.useActualLogger = true;
    const mkdirSync = vi.spyOn(fs, 'mkdirSync');
    const recordTrace = vi.spyOn(SullaLogger.prototype, 'recordChatStallTrace').mockReturnValue('written');
    const order: string[] = [];
    const service = Object.create(BackendGraphWebSocketService.prototype) as any;
    service.activeAborts = new Map([['desktop|cold-stop-thread', {
      stop: () => {
        order.push('abort');
        expect(mkdirSync).not.toHaveBeenCalled();
      },
    }]]);

    await service.handleChannelMessage('desktop', 'sulla-desktop', {
      type: 'stop_run', data: { threadId: 'cold-stop-thread' },
    });

    expect(order).toEqual(['abort']);
    expect(recordTrace).toHaveBeenCalledOnce();
    expect(mkdirSync).not.toHaveBeenCalled();
  });

  it('reports an active thread run from another channel and leaves non-agent state unknown', async() => {
    // risk: correctness — a channel-scoped idle answer must not interrupt a thread running under another channel.
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const service = Object.create(BackendGraphWebSocketService.prototype) as any;
    service.activeAborts = new Map([['mobile-relay|cross-channel-thread', {}]]);
    service.admittedTurns = new Map();
    service.readinessWaits = new Map();
    const handlers = new Map<string, (...args: any[]) => any>();
    const ipc = { handle: (channel: string, handler: (...args: any[]) => any) => handlers.set(channel, handler) };
    const agentWindows = { isAgentWebContents: (sender: unknown) => sender === 'agent-window' };
    new ChatRunStateIpcController(ipc, agentWindows, () => service).register();
    const runState = handlers.get('chat:run-state')!;

    expect(await runState({ sender: 'agent-window' }, 'sulla-desktop', 'cross-channel-thread')).toBe(true);
    expect(await runState({ sender: 'agent-window' }, 'sulla-desktop', 'idle-thread')).toBe(false);
    expect(await runState({ sender: 'desktop-window' }, 'sulla-desktop', 'cross-channel-thread')).toBeNull();
  });

  it('reports a turn admitted at dispatch while readiness is still pending and before activeAborts is set', async() => {
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    let releaseReadiness!: () => void;
    const readiness = new Promise<void>(resolve => { releaseReadiness = resolve; });
    const wait = vi.spyOn(AgentReadinessStatus, 'wait').mockImplementation(() => readiness);
    const service = Object.create(BackendGraphWebSocketService.prototype) as any;
    Object.assign(service, {
      activeAborts: new Map(),
      admittedTurns: new Map(),
      dispatchedRuns: new Set(),
      heartbeatTurnGates: new Map(),
      readinessWaits: new Map(),
      executeReadyTurn: vi.fn(async() => 'accepted'),
    });
    const dispatch = service.dispatchToAgent('desktop', 'sulla-desktop', 'hello', 'pending-thread');

    expect(service.activeAborts.size).toBe(0);
    const handlers = new Map<string, (...args: any[]) => any>();
    const ipc = { handle: (channel: string, handler: (...args: any[]) => any) => handlers.set(channel, handler) };
    const agentWindows = { isAgentWebContents: (sender: unknown) => sender === 'agent-window' };
    new ChatRunStateIpcController(ipc, agentWindows, () => service).register();

    await expect(handlers.get('chat:run-state')!({ sender: 'agent-window' }, 'desktop', 'pending-thread')).resolves.toBe(true);
    expect(wait).toHaveBeenCalledOnce();

    releaseReadiness();
    await expect(dispatch).resolves.toBe('accepted');
    expect(await handlers.get('chat:run-state')!({ sender: 'agent-window' }, 'desktop', 'pending-thread')).toBe(false);
    wait.mockRestore();
  });

  it('snapshots immutable Stop diagnostics, aborts before deferred persistence, and contains writer rejection', async() => {
    // risk: cancellation — Stop must not wait on disk or lose the pre-mutation run/activity snapshot.
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const order: string[] = [];
    const appender = new DeferredConversationAppender(() => order.push('persist'));
    const logger = new SullaLogger(appender);
    stopLoggerRef.current = logger;
    const traceError = vi.spyOn(globalThis.console, 'error').mockImplementation(() => undefined);
    const threadId = 'thread_1700000000000_1';
    const lastActivityMs = Date.now() - 15_000;
    const state = { metadata: {
      conversationId: threadId,
      threadId,
      runId: 'backend-run-before-stop',
      clientRunId: 'client-run-before-stop',
      lastActivityMs,
      isSubAgent: false,
    } };
    vi.spyOn(GraphRegistry, 'get').mockReturnValue({ state } as any);
    const service = Object.create(BackendGraphWebSocketService.prototype) as any;
    service.activeAborts = new Map([[`sulla-desktop|${ threadId }`, {
      stop: () => {
        order.push('abort');
        state.metadata.runId = 'backend-run-after-stop';
        state.metadata.clientRunId = 'client-run-after-stop';
        state.metadata.lastActivityMs = Date.now();
      },
    }]]);

    const secondWriteStarted = appender.waitForCallCount(2);
    const stopResult = service.handleChannelMessage('sulla-desktop', 'sulla-desktop', {
      type: 'stop_run', data: { threadId },
    });
    await stopResult;
    await appender.waitForCallCount(1);

    const oldRunHash = createHash('sha256').update('backend-run-before-stop').digest('hex');
    const newRunHash = createHash('sha256').update('backend-run-after-stop').digest('hex');
    expect(order).toEqual(['abort', 'persist']);
    expect(appender.writes[0]?.path).toContain('sulla-desktop_');
    expect(appender.writes[0]?.contents).toContain(`runId: ${ oldRunHash }`);
    expect(appender.writes[0]?.contents).toContain(`lastActivityAt: ${ lastActivityMs }`);
    expect(appender.writes[0]?.contents).not.toContain(newRunHash);

    // First write remains deferred; Stop already resolved. A failed text-log
    // append must be caught so the ordered JSONL write can still proceed.
    appender.rejectWrite(0, new Error('synthetic disk failure'));
    await secondWriteStarted;
    expect(traceError).toHaveBeenCalled();
    expect(appender.writes[1]?.path).toContain('conv_');
    expect(appender.writes[1]?.contents).toContain(`"runId":"${ oldRunHash }"`);
    appender.resolveWrite(1);
  });
});

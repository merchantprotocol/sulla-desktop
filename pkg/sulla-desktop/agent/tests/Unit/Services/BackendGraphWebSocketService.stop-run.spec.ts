// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import Module from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatRunStateIpcController } from '@pkg/main/chatRunStateIpc';
import { AgentReadinessStatus } from '@pkg/shared/agentReadinessStatus';
import { GraphRegistry } from '../../../services/GraphRegistry';
import { SullaLogger, type ConversationEvent, type TrainingLogExportPort } from '../../../services/SullaLogger';
import type { AgentTranscriptRuntimePort } from '../../../services/AgentTranscriptRuntime';
import type { TranscriptAcceptOutcome } from '../../../services/AgentTranscriptDirectWriter';
import type { SealedTranscriptEvent } from '../../../services/AgentTranscriptWalletSeal';
import type { LegacyTranscriptImportCounts } from '../../../services/LegacyTranscriptImporter';

const stopLoggerRef = { current: null as any, useActualLogger: false };
let actualGetConversationLogger: null | (() => any) = null;
const originalModuleLoad = (Module as any)._load;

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

class RecordingTranscriptRuntime implements AgentTranscriptRuntimePort {
  readonly accepted: Array<{ threadId: string; event: Record<string, unknown> | null }> = [];

  constructor(private readonly onAccept: () => void = () => undefined) {}

  seal(_threadId: string, event: Record<string, unknown>): SealedTranscriptEvent {
    return { event, excluded: 0 };
  }

  accept(threadId: string, sealed: SealedTranscriptEvent): TranscriptAcceptOutcome {
    this.onAccept();
    this.accepted.push({ threadId, event: sealed.event });
    return 'queued';
  }

  async flushThread(): Promise<boolean> { return true }
  async flushAll(): Promise<boolean> { return true }
  forgetPromptState(): void {}
  async backfill(): Promise<LegacyTranscriptImportCounts> {
    return { files: 0, lines: 0, inserted: 0, skipped: 0, malformed: 0, errors: 0 };
  }
}

class ThrowingTrainingLogExport implements TrainingLogExportPort {
  readonly writes: Array<{ conversationId: string; event: ConversationEvent }> = [];

  constructor(private readonly error: Error) {}

  write(conversationId: string, sealedEvent: ConversationEvent): boolean {
    this.writes.push({ conversationId, event: sealedEvent });
    throw this.error;
  }

  forgetConversation(): void {}
}

beforeEach(async() => {
  actualGetConversationLogger ??= (await vi.importActual<typeof import('../../../services/ConversationLogger')>(
    '../../../services/ConversationLogger'
  )).getConversationLogger;
  (vi.spyOn as any)(Module, '_load').mockImplementation((request: string, parent: unknown, isMain: boolean) => {
    if (request === './ConversationLogger') {
      return { getConversationLogger: () => stopLoggerRef.useActualLogger ? actualGetConversationLogger!() : stopLoggerRef.current };
    }
    return originalModuleLoad.call(Module, request, parent, isMain);
  });
});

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
    service.activeAborts = new Map([['desktop|parent-thread', { stop: () => parentAbort.abort() }]]);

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
    service.activeAborts = new Map([['mobile-relay|relay-thread', { stop: () => current.abort() }]]);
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
    service.completionWakeFlights = new Map();
    service.readinessWaits = new Map();
    const handlers = new Map<string, (...args: any[]) => any>();
    const ipc = { handle: (channel: string, handler: (...args: any[]) => any) => handlers.set(channel, handler) };
    const agentWindows = { isAgentWebContents: (sender: unknown) => sender === 'agent-window' };
    new ChatRunStateIpcController(ipc, agentWindows, () => service).register();
    const runState = handlers.get('chat:run-state')!;

    expect(await runState({ sender: 'agent-window' }, 'sulla-desktop', 'cross-channel-thread')).toBe('running');
    expect(await runState({ sender: 'agent-window' }, 'sulla-desktop', 'idle-thread')).toBe('idle');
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
      completionWakeFlights: new Map(),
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

    await expect(handlers.get('chat:run-state')!({ sender: 'agent-window' }, 'desktop', 'pending-thread')).resolves.toBe('running');
    expect(wait).toHaveBeenCalledOnce();

    releaseReadiness();
    await expect(dispatch).resolves.toBe('accepted');
    expect(await handlers.get('chat:run-state')!({ sender: 'agent-window' }, 'desktop', 'pending-thread')).toBe('idle');
    wait.mockRestore();
  });

  it('snapshots immutable Stop diagnostics, aborts before deferred persistence, and contains writer rejection', async() => {
    // risk: cancellation — Stop must not wait on disk or lose the pre-mutation run/activity snapshot.
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const order: string[] = [];
    const transcript = new RecordingTranscriptRuntime(() => order.push('persist'));
    const trainingLogs = new ThrowingTrainingLogExport(new Error('synthetic disk failure'));
    const logger = new SullaLogger(transcript, trainingLogs);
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

    await service.handleChannelMessage('sulla-desktop', 'sulla-desktop', {
      type: 'stop_run', data: { threadId },
    });

    const oldRunHash = createHash('sha256').update('backend-run-before-stop').digest('hex');
    const newRunHash = createHash('sha256').update('backend-run-after-stop').digest('hex');
    expect(order).toEqual(['persist', 'abort']);
    expect(transcript.accepted).toHaveLength(1);
    expect(transcript.accepted[0]?.threadId).toBe(threadId);
    expect(transcript.accepted[0]?.event).toMatchObject({
      type: 'chat_stall_trace',
      phase: 'stop_snapshot',
      runId: oldRunHash,
      lastActivityAt: lastActivityMs,
    });
    expect(JSON.stringify(transcript.accepted[0]?.event)).not.toContain(newRunHash);
    // A failing training-log export must be contained without failing Stop or dropping the transcript write.
    expect(trainingLogs.writes).toHaveLength(1);
    expect(traceError).toHaveBeenCalled();
  });
});

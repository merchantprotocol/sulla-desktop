// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { ToolExecutor, type ToolExecutorContext } from '@pkg/agent/controllers/ToolExecutor';
import type { BaseThreadState } from '@pkg/agent/nodes/Graph';
import { ChatStallTraceRecorder, type ChatStallTraceWriter } from '@pkg/agent/services/ChatStallTraceRecorder';
import type { ConversationEvent } from '@pkg/agent/services/SullaLogger';

const THREAD_ID = 'thread_1700000000000_1';
const RUN_ID = 'graph-run-synthetic';
const CLIENT_RUN_ID = 'client-run-synthetic';
const PRIVATE_ARGS = 'SYNTHETIC_PRIVATE_TOOL_ARGUMENTS';
const PRIVATE_RESULT = 'SYNTHETIC_PRIVATE_TOOL_RESULT';

class ThreadStateFixture {
  static create(): BaseThreadState {
    return {
      messages: [],
      metadata: {
        action: 'use_tools', threadId: THREAD_ID, wsChannel: 'synthetic', llmModel: 'fixture', llmLocal: false,
        cycleComplete: false, waitingForUser: false, isSubAgent: false, subAgentDepth: 0, options: {},
        currentNodeId: 'fixture-node', consecutiveSameNode: 0, iterations: 0, revisionCount: 0,
        maxIterationsReached: false, memory: { knowledgeBaseContext: '', chatSummariesContext: '' },
        subGraph: { state: 'completed', name: 'hierarchical', prompt: '', response: '' },
        finalSummary: '', finalState: 'running', returnTo: null,
        conversationId: THREAD_ID, runId: RUN_ID, clientRunId: CLIENT_RUN_ID, toolStepProvider: 'codex',
      } as BaseThreadState['metadata'],
    };
  }
}

class TraceRowWriter implements ChatStallTraceWriter {
  readonly events: ConversationEvent[] = [];
  write(_threadId: string, event: ConversationEvent): boolean { this.events.push(event); return true }
}

/** Drives actual ToolExecutor capture boundaries through the production recorder. */
class ToolExecutorTraceFixture {
  readonly writer = new TraceRowWriter();
  readonly recorder = new ChatStallTraceRecorder(this.writer, () => 1_700_000_000_000);
  readonly state = ThreadStateFixture.create();
  readonly deliveries: unknown[] = [];
  sendResult = true;
  readonly executor: ToolExecutor;

  constructor() {
    const context: ToolExecutorContext = {
      nodeId: 'fixture-node', nodeName: 'Synthetic CLI', currentNodeRunContext: null,
      wsChatMessage: async() => true,
      bumpStateVersion: () => undefined,
      recordChatStallTrace: (state, fields) => {
        const metadata = state.metadata as any;
        const threadId = typeof metadata.conversationId === 'string' ? metadata.conversationId : metadata.threadId;
        const runId = typeof metadata.runId === 'string' ? metadata.runId : undefined;
        const clientRunId = typeof metadata.clientRunId === 'string' ? metadata.clientRunId : undefined;
        this.recorder.record({ threadId, ...(runId ? { runId } : {}), ...(clientRunId ? { clientRunId } : {}), ...fields }, runId);
      },
    };
    this.executor = new ToolExecutor(context);
    Object.defineProperty(this.executor, 'dispatchToWebSocket', {
      configurable: true,
      value: async(_channel: string, message: unknown) => {
        this.deliveries.push(message);
        return this.sendResult;
      },
    });
  }
}

describe('ToolExecutor chat stall trace producers', () => {
  it('correlates synthetic CLI start, completion, UI delivery and queued results without inferring receipt', async() => {
    // risk: diagnostics accuracy and privacy — every observed boundary shares call/run identity, but content and unsupported ACKs stay out.
    const fixture = new ToolExecutorTraceFixture();
    const successfulCall = 'synthetic-call-success';
    const failedCall = 'synthetic-call-failed';

    await fixture.executor.emitToolCallEvent(fixture.state, successfulCall, 'synthetic_cli', PRIVATE_ARGS, 'provider');
    fixture.sendResult = true;
    expect(await fixture.executor.emitToolResultEvent(
      fixture.state, successfulCall, true, undefined, PRIVATE_RESULT, undefined, 'provider',
    )).toBe(true);
    await fixture.executor.appendToolResultMessage(fixture.state, 'synthetic_cli', {
      toolName: 'synthetic_cli', toolCallId: successfulCall, success: true, result: PRIVATE_RESULT,
    } as any);

    await fixture.executor.emitToolCallEvent(fixture.state, failedCall, 'synthetic_cli', PRIVATE_ARGS, 'provider');
    fixture.sendResult = false;
    expect(await fixture.executor.emitToolResultEvent(
      fixture.state, failedCall, false, 'synthetic failure', PRIVATE_RESULT, undefined, 'provider',
    )).toBe(false);
    await fixture.executor.appendToolResultMessage(fixture.state, 'synthetic_cli', {
      toolName: 'synthetic_cli', toolCallId: failedCall, success: false, error: 'synthetic failure', result: PRIVATE_RESULT,
    } as any);

    const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
    const successfulRows = fixture.writer.events.filter(row => row.callId === hash(successfulCall));
    const failedRows = fixture.writer.events.filter(row => row.callId === hash(failedCall));
    const expectedPhases = ['tool_started', 'executor_completed', 'ui_result_sent', 'result_queued'];

    expect(successfulRows.map(row => row.phase)).toEqual(expectedPhases);
    expect(failedRows.map(row => row.phase)).toEqual(['tool_started', 'executor_completed', 'ui_result_not_sent', 'result_queued']);
    for (const row of fixture.writer.events) {
      expect(row.runId).toBe(hash(RUN_ID));
      expect(row.clientRunId).toBe(hash(CLIENT_RUN_ID));
      expect(row.providerAck).toBe('unknown');
      expect(row.cliReceipt).toBe('unknown');
    }
    expect(successfulRows[1]).toMatchObject({ provider: 'codex', success: true, status: 'completed' });
    expect(successfulRows[2]).toMatchObject({ provider: 'codex', status: 'ok' });
    expect(failedRows[1]).toMatchObject({ provider: 'codex', success: false, status: 'failed' });
    expect(failedRows[2]).toMatchObject({ provider: 'codex', status: 'error' });
    expect(fixture.writer.events.some(row => row.phase === 'cli_receipt' || row.cliReceipt === 'observed')).toBe(false);
    expect(JSON.stringify(fixture.writer.events)).not.toContain(PRIVATE_ARGS);
    expect(JSON.stringify(fixture.writer.events)).not.toContain(PRIVATE_RESULT);
  });
});

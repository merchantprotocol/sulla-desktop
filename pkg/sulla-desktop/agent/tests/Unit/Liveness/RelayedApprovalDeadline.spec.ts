// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * C7 for relayed tool calls: a write that needs the human's approval waits in
 * decisions.request(..., signal). The desktop executor's transport deadline
 * used to be that signal, so the human's approval was aborted after 120 s.
 * These specs drive a real BaseTool through the real DesktopExecutorRoute that
 * /internal/desktop-executor uses (human-wait-aware deadline + caller-gone
 * signal) and check that only the tool's own work is charged to the deadline.
 */
import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DesktopExecutorRoute, type DesktopExecutorCall } from '../../../../main/DesktopExecutorRoute';

import { HumanWaitAwareDeadline } from '../../../services/HumanWaitAwareDeadline';
import { BaseTool, type ToolMetadata, type ToolResponse } from '../../../tools/base';
import { toolDecisionPort, UnavailableToolDecisionPort, type ToolDecisionHandle, type ToolDecisionPort } from '../../../tools/toolDecisionPort';

const MINUTE = 60_000;
const WRITER_DEADLINE_MS = 120_000;

/** A human who answers after `answerAfterMs`; an aborted wait ends the way the decision service ends it. */
class HumanDecisionPort implements ToolDecisionPort {
  readonly requests: Array<AbortSignal | undefined> = [];
  constructor(private readonly answerAfterMs: number) {}
  async requiresApproval(): Promise<boolean> { return true }
  async request(_input: unknown, _timeoutMs?: number, signal?: AbortSignal): Promise<ToolDecisionHandle> {
    this.requests.push(signal);
    const result = new Promise<any>(resolve => {
      const timer = setTimeout(() => resolve({ status: 'approved', answers: [], answeredBy: { kind: 'human' } }), this.answerAfterMs);
      signal?.addEventListener('abort', () => { clearTimeout(timer); resolve({ status: 'expired', answers: [] }) }, { once: true });
    });
    return { record: { id: 'decision-1', title: 'Allow?', kind: 'approval' } as any, result };
  }
}

class RelayedWriteTool extends BaseTool {
  name = 'relayed_write';
  description = 'A relayed write that needs approval.';
  metadata: ToolMetadata = { category: 'test', operationTypes: ['execute'] };
  readonly executions: number[] = [];
  constructor(private readonly workMs = 0) { super() }
  protected async _validatedCall(): Promise<ToolResponse> {
    this.executions.push(Date.now());
    if (this.workMs) await new Promise(resolve => setTimeout(resolve, this.workMs));
    return { successBoolean: true, responseString: 'Write completed.' };
  }
}

/** An HTTP response that records what the route writes; close() is the caller going away. */
class RecordedResponse extends EventEmitter {
  headersSent = false;
  writableEnded = false;
  status?: number;
  readonly headers: Record<string, string> = {};
  readonly chunks: string[] = [];
  writeHead(status: number, headers: Record<string, string>): this { this.status = status; Object.assign(this.headers, headers); this.headersSent = true; return this }
  write(chunk: string): boolean { this.chunks.push(chunk); return true }
  end(chunk?: string): this { if (chunk) this.chunks.push(chunk); this.writableEnded = true; this.emit('close'); return this }
  close(): void { this.emit('close') }
}

/** One /internal/desktop-executor request through the real DesktopExecutorRoute. */
class DesktopExecutorRequest {
  readonly response = new RecordedResponse();
  readonly call: DesktopExecutorCall = new DesktopExecutorRoute().open(this.response);
  constructor(readonly tool: RelayedWriteTool) {}
  run(): Promise<unknown> { return this.call.run(this.tool, {}, WRITER_DEADLINE_MS) }
  get deadlineAborted(): boolean { return this.call.deadlineSignal?.aborted === true }
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0) });
afterEach(() => { vi.useRealTimers(); toolDecisionPort.register(new UnavailableToolDecisionPort()) });

describe('relayed approval wait is not bound by the transport deadline', () => {
  it('runs a relayed write the human approves after ten minutes, well past the 120 s deadline', async() => {
    // risk: orchestration liveness — a worker's write is aborted and reported retryable while the human is deciding
    toolDecisionPort.register(new HumanDecisionPort(10 * MINUTE));
    const request = new DesktopExecutorRequest(new RelayedWriteTool());
    const outcome = request.run();
    await vi.advanceTimersByTimeAsync(10 * MINUTE + 1_000);
    await expect(outcome).resolves.toMatchObject({ success: true, result: 'Write completed.\nApproved by your human.' });
    expect(request.deadlineAborted).toBe(false);
    expect(request.tool.executions).toEqual([10 * MINUTE]);
    // The caller was told the call waits on a human, so its own deadline stands down.
    expect(request.response.headers['x-sulla-human-wait']).toBe('1');
    request.call.dispose();
  });

  it('still charges the tool\'s own execution after approval to the deadline', async() => {
    // risk: removing the approval bound must not let a hung write run past its deadline
    toolDecisionPort.register(new HumanDecisionPort(10 * MINUTE));
    const request = new DesktopExecutorRequest(new RelayedWriteTool(10 * MINUTE));
    const outcome = request.run().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(10 * MINUTE + WRITER_DEADLINE_MS - 1_000);
    expect(request.deadlineAborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(request.deadlineAborted).toBe(true);
    await expect(outcome).resolves.toMatchObject({ message: 'Desktop executor deadline exceeded' });
    request.call.dispose();
  });

  it('ends the approval wait when the caller goes away, without executing', async() => {
    // risk: a write runs after its worker stopped listening, so the side effect is never reported
    toolDecisionPort.register(new HumanDecisionPort(60 * MINUTE));
    const request = new DesktopExecutorRequest(new RelayedWriteTool());
    const outcome = request.run();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    request.response.close();
    await vi.advanceTimersByTimeAsync(0);
    await expect(outcome).resolves.toMatchObject({ success: false });
    expect(request.call.callerSignal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(request.tool.executions).toEqual([]);
    request.call.dispose();
  });

  it('keeps the work used before the wait on the budget', async() => {
    // risk: a pause that resets the budget lets a slow tool run for a fresh deadline after each approval
    const deadline = new HumanWaitAwareDeadline(WRITER_DEADLINE_MS);
    await vi.advanceTimersByTimeAsync(100_000);
    let release!: () => void;
    const waited = deadline.whileWaitingOnHuman(new Promise<void>(resolve => { release = resolve }));
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(deadline.signal.aborted).toBe(false);
    release();
    await waited;
    await vi.advanceTimersByTimeAsync(19_000);
    expect(deadline.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(deadline.signal.aborted).toBe(true);
  });
});

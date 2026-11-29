// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * C7, direct executor hop: sulla-tools' HttpDesktopExecutor used to abort its
 * HTTP request at deadlineMs, so even with the Desktop pausing the tool's
 * deadline during a human approval, the caller cut the approval off. These
 * specs run the real HttpDesktopExecutor against a real local HTTP server wired
 * like /internal/desktop-executor (DesktopExecutorResponse + HumanWaitAwareDeadline
 * + a real BaseTool that needs approval). Timings are scaled down; the protocol
 * is the same.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { HttpDesktopExecutor } from '../../../../../../packages/runtime-protocol/src/desktopExecutor';
import { HUMAN_WAIT_HEADER } from '../../../../../../packages/runtime-protocol/src/humanWaitHeartbeat';
import { DesktopExecutorResponse } from '../../../../main/DesktopExecutorResponse';
import { HumanWaitAwareDeadline } from '../../../services/HumanWaitAwareDeadline';
import { BaseTool, type ToolResponse } from '../../../tools/base';
import { toolDecisionPort, UnavailableToolDecisionPort, type ToolDecisionHandle, type ToolDecisionPort } from '../../../tools/toolDecisionPort';

const DEADLINE_MS = 150;
const HEARTBEAT_MS = 30;
const IDLE_LIMIT_MS = 250;

class DelayedHumanDecisionPort implements ToolDecisionPort {
  constructor(private readonly answerAfterMs: number) {}
  async requiresApproval(): Promise<boolean> { return true }
  async request(_input: unknown, _timeoutMs?: number, signal?: AbortSignal): Promise<ToolDecisionHandle> {
    const result = new Promise<any>(resolve => {
      const timer = setTimeout(() => resolve({ status: 'approved', answers: [], answeredBy: { kind: 'human' } }), this.answerAfterMs);
      signal?.addEventListener('abort', () => { clearTimeout(timer); resolve({ status: 'expired', answers: [] }) }, { once: true });
    });
    return { record: { id: 'decision-1', title: 'Allow?', kind: 'approval' } as any, result };
  }
}

class ApprovedWriteTool extends BaseTool {
  name = 'approved_write';
  description = 'A write that needs the human\'s approval.';
  metadata = { category: 'test', operationTypes: ['execute'] as const };
  executions = 0;
  constructor(private readonly workMs: number) { super() }
  protected async _validatedCall(): Promise<ToolResponse> {
    this.executions++;
    await new Promise(resolve => setTimeout(resolve, this.workMs));
    return { successBoolean: true, responseString: 'Write completed.' };
  }
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>;

/** A Desktop executor endpoint on a real local port. */
class LocalDesktop {
  private server?: http.Server;
  async start(handler: Handler): Promise<string> {
    this.server = http.createServer((req, res) => { req.resume(); req.on('end', () => void handler(req, res)) });
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${ (this.server.address() as AddressInfo).port }`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server!.close(() => resolve()));
    this.server = undefined;
  }
}

/** The /internal/desktop-executor wiring from chatCompletionsServer. */
function desktopExecutorRoute(tool: ApprovedWriteTool): Handler {
  return async(_req, res) => {
    const reply = new DesktopExecutorResponse(res, undefined, HEARTBEAT_MS);
    const deadline = new HumanWaitAwareDeadline(DEADLINE_MS, Date.now, undefined, reply);
    tool.approvalSignal = deadline.signal;
    tool.humanWaitScope = deadline;
    try {
      const result = await Promise.race([
        tool.call({}),
        new Promise<never>((_resolve, reject) => deadline.signal.addEventListener('abort', () => reject(new Error('Desktop executor deadline exceeded')), { once: true })),
      ]);
      reply.send(200, { success: true, result });
    } catch (error) {
      reply.send(504, { success: false, error: { code: 'deadline_exceeded', message: (error as Error).message } });
    } finally {
      reply.stop();
      deadline.dispose();
    }
  };
}

const desktop = new LocalDesktop();
const ctx = { request_id: 'req-human-wait' } as any;

afterEach(async() => {
  await desktop.stop();
  toolDecisionPort.register(new UnavailableToolDecisionPort());
});

describe('direct Desktop executor hop does not cap a human approval wait', () => {
  it('returns the approved write when the human answers long after the transport deadline', async() => {
    // risk: orchestration liveness — the caller aborts a worker's approved write while the human is still deciding
    toolDecisionPort.register(new DelayedHumanDecisionPort(DEADLINE_MS * 5));
    const tool = new ApprovedWriteTool(5);
    const endpoint = await desktop.start(desktopExecutorRoute(tool));
    const executor = new HttpDesktopExecutor(endpoint, 'token', { humanWaitIdleLimitMs: IDLE_LIMIT_MS });

    const result = await executor.execute(ctx, 'test', 'approved_write', {}, { deadlineMs: DEADLINE_MS, operationTypes: ['execute'] });

    expect(result).toMatchObject({ success: true });
    expect(String(result.result && (result.result as any).result)).toContain('Write completed.');
    expect(tool.executions).toBe(1);
  });

  it('still reports the deadline when the tool\'s own work after approval overruns it', async() => {
    // risk: pausing for the human must not let a hung write run unbounded once approved
    toolDecisionPort.register(new DelayedHumanDecisionPort(DEADLINE_MS * 2));
    const tool = new ApprovedWriteTool(DEADLINE_MS * 10);
    const endpoint = await desktop.start(desktopExecutorRoute(tool));
    const executor = new HttpDesktopExecutor(endpoint, 'token', { humanWaitIdleLimitMs: IDLE_LIMIT_MS });

    const startedAt = Date.now();
    const result = await executor.execute(ctx, 'test', 'approved_write', {}, { deadlineMs: DEADLINE_MS, operationTypes: ['execute'] });

    expect(result).toMatchObject({ success: false, error: { code: 'deadline_exceeded' } });
    expect(Date.now() - startedAt).toBeLessThan(DEADLINE_MS * 8);
  });

  it('keeps the fixed deadline for a call that never waits on a human', async() => {
    // risk: a hung Desktop tool with no approval would hold its worker forever
    const endpoint = await desktop.start(() => { /* never answers */ });
    const executor = new HttpDesktopExecutor(endpoint, 'token', { humanWaitIdleLimitMs: IDLE_LIMIT_MS * 100 });

    const startedAt = Date.now();
    const result = await executor.execute(ctx, 'test', 'slow', {}, { deadlineMs: DEADLINE_MS });

    expect(result).toMatchObject({ success: false, error: { code: 'deadline_exceeded' } });
    expect(Date.now() - startedAt).toBeLessThan(DEADLINE_MS + IDLE_LIMIT_MS);
  });

  it('gives up when the Desktop goes silent during a human wait', async() => {
    // risk: a Desktop that froze mid-approval would hold its worker forever
    const endpoint = await desktop.start((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', [HUMAN_WAIT_HEADER]: '1' });
      res.write(' ');
      // ...and no heartbeat after that.
    });
    const executor = new HttpDesktopExecutor(endpoint, 'token', { humanWaitIdleLimitMs: IDLE_LIMIT_MS });

    const result = await executor.execute(ctx, 'test', 'frozen', {}, { deadlineMs: DEADLINE_MS * 100 });

    expect(result).toMatchObject({ success: false, error: { code: 'deadline_exceeded' } });
    expect(result.error?.message).toMatch(/stopped responding while the call waited on a human/);
  });
});

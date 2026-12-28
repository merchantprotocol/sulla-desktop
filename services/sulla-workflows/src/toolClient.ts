// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { setTimeout as delay } from 'node:timers/promises';

import { fetch as undiciFetch } from 'undici';

import { AgentJobOutcomeExtractor, AgentStepFailed, AgentStepQuotaExhausted, type AgentJobOutcome } from './AgentJobOutcomeExtractor.js';
import { META_TOOL_CATEGORIES } from './metaToolCategories.js';
import { WorkflowVmExecTransport } from './WorkflowVmExecTransport.js';

export class WorkflowToolCallFailure extends Error {
  constructor(toolName: string, failureText: string) {
    super(`${ toolName } failed: ${ WorkflowToolCallFailure.safeFailureText(failureText) }`);
    this.name = 'WorkflowToolCallFailure';
  }

  static fromResult(toolName: string, result: unknown): WorkflowToolCallFailure | undefined {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
    const value = result as Record<string, unknown>;
    if (value.success !== false && value.successBoolean !== false) return undefined;

    const error = value.error;
    const failureText = [
      value.responseString,
      typeof error === 'string' ? error : error && typeof error === 'object' ? (error as Record<string, unknown>).message : undefined,
      value.message,
    ].find((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0)
      ?? 'Tool reported failure without details.';

    return new WorkflowToolCallFailure(toolName, failureText);
  }

  private static safeFailureText(value: string): string {
    return value
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[REDACTED]@')
      .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
      .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[abprse]-[A-Za-z0-9-]{8,})/g, '[REDACTED]')
      .replace(/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|credential|authorization)["']?\s*[:=]\s*["']?)[^"'\s,;}\]]+/gi, '$1[REDACTED]')
      .slice(0, 500);
  }
}

export class WorkflowToolClient {
  private readonly token: string;
  private readonly managerUrl: string;
  private readonly request: typeof fetch;
  private readonly vmExecTransport: WorkflowVmExecTransport;

  constructor(token: string, request?: typeof fetch, vmExecTransport?: WorkflowVmExecTransport);
  constructor(token: string, managerUrl: string, request?: typeof fetch, vmExecTransport?: WorkflowVmExecTransport);
  constructor(
    token: string,
    managerUrlOrRequest: string | typeof fetch = process.env.SULLA_MANAGER_URL ?? 'http://sulla_workflow_manager:8788',
    requestOrTransport?: typeof fetch | WorkflowVmExecTransport,
    vmExecTransport = new WorkflowVmExecTransport(),
  ) {
    this.token = token;
    this.managerUrl = typeof managerUrlOrRequest === 'string' ? managerUrlOrRequest : (process.env.SULLA_MANAGER_URL ?? 'http://sulla_workflow_manager:8788');
    this.request = typeof managerUrlOrRequest === 'function'
      ? managerUrlOrRequest
      : typeof requestOrTransport === 'function'
        ? requestOrTransport
        : undiciFetch as unknown as typeof fetch;
    this.vmExecTransport = requestOrTransport instanceof WorkflowVmExecTransport ? requestOrTransport : vmExecTransport;
  }

  async call(tool: string, input: Record<string, unknown>, category?: string): Promise<any> {
    const slash = tool.indexOf('/');
    const resolvedCategory = slash > 0 ? tool.slice(0, slash) : category ?? META_TOOL_CATEGORIES[tool] ?? 'meta';
    const resolvedTool = slash > 0 ? tool.slice(slash + 1) : tool;
    const requestPolicy = this.vmExecTransport.requestPolicy(resolvedCategory, resolvedTool, input, 'runner');
    const response = await this.request(`${ this.managerUrl }/internal/tools/${ encodeURIComponent(resolvedCategory) }/${ encodeURIComponent(resolvedTool) }`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ this.token }`,
      },
      body: JSON.stringify(requestPolicy.forwardedInput),
      // The signal remains active through response.json(), covering both headers and body.
      ...(requestPolicy.fetchOptions ?? {}),
    });
    const json = await response.json().catch(() => response.ok ? { error: `non-JSON response (${ response.status })` } : null);
    if (!response.ok) {
      const error = json?.error;
      if (typeof error === 'string') throw new Error(error);
      if (typeof error?.message === 'string') throw new Error(error.message);
      throw new Error(`Tool ${ tool } failed with HTTP ${ response.status }`);
    }
    const result = this.unwrap(json);
    const failure = WorkflowToolCallFailure.fromResult(tool, result);
    if (failure) throw failure;
    return result;
  }

  private unwrap(value: unknown): unknown {
    let current = value;
    for (let i = 0; i < 8; i++) {
      if (current && typeof current === 'object' && !Array.isArray(current)) {
        const envelope = current as Record<string, unknown>;
        // Do not discard a structured failure payload that itself also has a
        // `result` field. Only successful transport envelopes may be unwrapped.
        if (envelope.success === false || envelope.successBoolean === false) return current;
        if ('result' in envelope) {
          current = envelope.result;
          continue;
        }
      }
      if (typeof current === 'string') {
        try { current = JSON.parse(current); continue } catch { /* plain tool output */ }
      }
      break;
    }
    return current;
  }
}

export interface WorkflowToolInvoker {
  call(tool: string, input: Record<string, unknown>, category?: string): Promise<any>;
}

export interface DesktopAgentLauncherOptions {
  /** Delay between check_agent_jobs polls. */
  pollIntervalMs?: number;
  /** Overall bound on one agent step; a job still unsettled after this fails the step. */
  timeoutMs?: number;
  /** Clock for the timeout guard. */
  now?: () => number;
}

export class DesktopAgentLauncher {
  static readonly DEFAULT_POLL_INTERVAL_MS = 2_000;
  static readonly DEFAULT_TIMEOUT_MS = 4 * 60 * 60_000;

  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(
    private readonly tools: WorkflowToolInvoker,
    private readonly wait: (milliseconds: number) => Promise<void> = delay,
    private readonly outcomes: AgentJobOutcomeExtractor = new AgentJobOutcomeExtractor(),
    options: DesktopAgentLauncherOptions = {},
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? DesktopAgentLauncher.DEFAULT_POLL_INTERVAL_MS;
    this.timeoutMs = options.timeoutMs ?? DesktopAgentLauncher.DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
  }

  async run(agentId: string, prompt: string, label: string, nodeId?: string, occurrence = 0): Promise<{ output: unknown; threadId?: string }> {
    // `sulla-desktop` is the default Desktop persona, not an agent-definition
    // slug. Treat it exactly like an omitted selector.
    const task = agentId && agentId !== 'sulla-desktop' ? { prompt, agentId, label } : { prompt, label };
    const launched = await this.tools.call('spawn_agent', { tasks: [task] });
    const jobId = launched?.jobId ?? launched?.id;
    if (!jobId) throw new Error(`meta/spawn_agent did not return a job id: ${ JSON.stringify(launched) }`);

    const deadline = this.now() + this.timeoutMs;
    while (true) {
      const outcome = await this.poll(jobId);
      switch (outcome.state) {
      case 'succeeded':
        return { output: outcome.output, ...(outcome.threadId ? { threadId: outcome.threadId } : {}) };
      case 'failed':
        throw new AgentStepFailed(
          outcome.status === 'not_found'
            ? `Agent ${ label } job ${ jobId } was not found`
            : `Agent ${ label } ended ${ outcome.status }: ${ outcome.message }`,
          outcome.status === 'not_found' ? 'missing' : 'failed',
          label,
          jobId,
          outcome.status,
        );
      case 'parked':
        throw outcome.quota
          ? new AgentStepQuotaExhausted(
            `Agent ${ label } is parked: provider quota exhausted${ outcome.providerId ? ` (${ outcome.providerId })` : '' }, resets ${ this.outcomes.describeWake(outcome.wakeAt) }. Failing the step instead of waiting.`,
            label,
            jobId,
            outcome.wakeAt,
            outcome.providerId,
          )
          : new AgentStepFailed(
            `Agent ${ label } is parked until a distant wake time, resumes ${ this.outcomes.describeWake(outcome.wakeAt) }: ${ outcome.reason }. Failing the step instead of waiting.`,
            'parked',
            label,
            jobId,
            'parked',
          );
      case 'pending':
        break;
      }
      if (this.now() + this.pollIntervalMs > deadline) {
        throw new AgentStepFailed(
          `Agent ${ label } job ${ jobId } did not settle within ${ Math.round(this.timeoutMs / 60_000) } minutes`,
          'timeout',
          label,
          jobId,
          'timeout',
        );
      }
      await this.wait(this.pollIntervalMs);
    }
  }

  private async poll(jobId: string): Promise<AgentJobOutcome> {
    let snapshot: unknown;
    try {
      snapshot = await this.tools.call('check_agent_jobs', { jobId }, 'agents');
    } catch (error) {
      const missing = this.outcomes.fromLookupError(error, jobId);
      if (missing) return missing;
      throw error;
    }
    return this.outcomes.inspect(snapshot, jobId);
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { setTimeout as delay } from 'node:timers/promises';

import { fetch as undiciFetch } from 'undici';

import { FailureMessageSanitizer } from '../../../packages/workflow-engine/src/FailureMessageSanitizer.js';
import { ToolCallFailureClassifier } from '../../../packages/workflow-engine/src/ToolCallFailureClassifier.js';

import { AgentJobOutcomeExtractor, AgentStepFailed, AgentStepQuotaExhausted, type AgentJobOutcome } from './AgentJobOutcomeExtractor.js';
import { WorkflowToolTargetResolver, type WorkflowToolTarget } from './WorkflowToolTargetResolver.js';
import { WorkflowVmExecTransport } from './WorkflowVmExecTransport.js';

/**
 * A workflow tool call that failed: HTTP non-2xx, a non-JSON body, or a result
 * the ToolCallFailureClassifier flags (success/ok false, non-zero exit code,
 * bare error payload, `Command failed with exit code N` text). The message
 * carries the tool's own failure text (stderr, exit code), sanitized.
 */
export class WorkflowToolCallFailure extends Error {
  private static readonly sanitizer = new FailureMessageSanitizer(500);
  private static readonly classifier = new ToolCallFailureClassifier();

  constructor(toolName: string, failureText: string, readonly exitCode?: number, readonly httpStatus?: number) {
    super(`${ toolName } failed: ${ WorkflowToolCallFailure.sanitizer.sanitize(failureText) || 'Tool reported failure without details.' }`);
    this.name = 'WorkflowToolCallFailure';
  }

  /** The failure in `result`, or undefined when the classifier says the result is a success. */
  static fromResult(toolName: string, result: unknown, classifier: ToolCallFailureClassifier = WorkflowToolCallFailure.classifier): WorkflowToolCallFailure | undefined {
    const failure = classifier.classify(result);

    return failure ? new WorkflowToolCallFailure(toolName, failure.message, failure.exitCode) : undefined;
  }
}

/** Parsed body of one manager tool response. */
interface ToolHttpBody {
  readonly json?: unknown;
  readonly text:  string;
  readonly isJson: boolean;
}

export class WorkflowToolClient {
  private readonly token: string;
  private readonly managerUrl: string;
  private readonly request: typeof fetch;
  private readonly vmExecTransport: WorkflowVmExecTransport;
  private readonly targets: WorkflowToolTargetResolver;
  private readonly classifier: ToolCallFailureClassifier;

  constructor(token: string, request?: typeof fetch, vmExecTransport?: WorkflowVmExecTransport, targets?: WorkflowToolTargetResolver, classifier?: ToolCallFailureClassifier);
  constructor(token: string, managerUrl: string, request?: typeof fetch, vmExecTransport?: WorkflowVmExecTransport, targets?: WorkflowToolTargetResolver, classifier?: ToolCallFailureClassifier);
  constructor(
    token: string,
    managerUrlOrRequest: string | typeof fetch = process.env.SULLA_MANAGER_URL ?? 'http://sulla_workflow_manager:8788',
    requestOrTransport?: typeof fetch | WorkflowVmExecTransport,
    transportOrTargets?: WorkflowVmExecTransport | WorkflowToolTargetResolver,
    targetsOrClassifier?: WorkflowToolTargetResolver | ToolCallFailureClassifier,
    classifier?: ToolCallFailureClassifier,
  ) {
    this.token = token;
    this.managerUrl = typeof managerUrlOrRequest === 'string' ? managerUrlOrRequest : (process.env.SULLA_MANAGER_URL ?? 'http://sulla_workflow_manager:8788');
    this.request = typeof managerUrlOrRequest === 'function'
      ? managerUrlOrRequest
      : typeof requestOrTransport === 'function'
        ? requestOrTransport
        : undiciFetch as unknown as typeof fetch;
    const optional = [requestOrTransport, transportOrTargets, targetsOrClassifier, classifier];
    this.vmExecTransport = optional.find((value): value is WorkflowVmExecTransport => value instanceof WorkflowVmExecTransport) ?? new WorkflowVmExecTransport();
    this.targets = optional.find((value): value is WorkflowToolTargetResolver => value instanceof WorkflowToolTargetResolver) ?? new WorkflowToolTargetResolver();
    this.classifier = optional.find((value): value is ToolCallFailureClassifier => value instanceof ToolCallFailureClassifier) ?? new ToolCallFailureClassifier();
  }

  /**
   * Call a tool by bare or qualified name. Throws WorkflowToolTargetError for
   * an unresolvable name and WorkflowToolCallFailure for any failed call.
   */
  async call(tool: string, input: Record<string, unknown>, category?: string): Promise<any> {
    const target = this.targets.resolve(tool, category);
    const requestPolicy = this.vmExecTransport.requestPolicy(target.category, target.tool, input, 'runner');
    const response = await this.request(`${ this.managerUrl }/internal/tools/${ encodeURIComponent(target.category) }/${ encodeURIComponent(target.tool) }`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ this.token }`,
      },
      body: JSON.stringify(requestPolicy.forwardedInput),
      // The signal remains active through the body read, covering both headers and body.
      ...(requestPolicy.fetchOptions ?? {}),
    });
    const body = await this.readBody(response);
    if (!response.ok) throw this.httpFailure(target, response.status, body);
    if (!body.isJson) {
      // The tool API always answers JSON; plain text is an upstream fallback page or raw
      // command output. Keep its real text (e.g. `Command failed with exit code 2: …`).
      const classified = this.classifier.classify(body.text);
      throw new WorkflowToolCallFailure(
        target.scope,
        classified?.message ?? `non-JSON response (HTTP ${ response.status }): ${ body.text || '(empty body)' }`,
        classified?.exitCode,
        response.status,
      );
    }

    const failure = WorkflowToolCallFailure.fromResult(target.scope, body.json, this.classifier);
    if (failure) throw failure;

    return this.unwrap(body.json);
  }

  private async readBody(response: Response): Promise<ToolHttpBody> {
    const text = await response.text().catch(() => '');
    const trimmed = text.trim();
    if (!trimmed) return { text: '', isJson: false };
    try {
      return { json: JSON.parse(trimmed), text, isJson: true };
    } catch {
      return { text, isJson: false };
    }
  }

  private httpFailure(target: WorkflowToolTarget, status: number, body: ToolHttpBody): WorkflowToolCallFailure {
    const classified = body.isJson ? this.classifier.classify(body.json) : this.classifier.classify(body.text);
    const json = body.json as Record<string, any> | undefined;
    const error = json && typeof json === 'object' ? json.error : undefined;
    const detail = classified?.message
      ?? (typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : undefined)
      ?? (body.text.trim() || 'no response body');

    return new WorkflowToolCallFailure(target.scope, `HTTP ${ status }: ${ detail }`, classified?.exitCode, status);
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
    const launched = await this.tools.call('meta/spawn_agent', { tasks: [task] });
    const jobId = launched?.jobId ?? launched?.id;
    if (!jobId) throw new Error(`meta/spawn_agent did not return a job id: ${ JSON.stringify(launched) }`);

    const deadline = this.now() + this.timeoutMs;
    while (true) {
      const outcome = await this.poll(jobId, deadline);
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
        // Quota parks fail fast; any other park reaches here only when it wakes after this step's
        // deadline. Either way the job would otherwise sit on Desktop until its wake time.
        await this.stopQuietly(jobId);
        throw outcome.quota
          ? new AgentStepQuotaExhausted(
            `Agent ${ label } is parked: provider quota exhausted${ outcome.providerId ? ` (${ outcome.providerId })` : '' }, resets ${ this.outcomes.describeWake(outcome.wakeAt) }. Failing the step instead of waiting.`,
            label,
            jobId,
            outcome.wakeAt,
            outcome.providerId,
          )
          : new AgentStepFailed(
            `Agent ${ label } is parked until after the step deadline (${ Math.round(this.timeoutMs / 60_000) } minutes), resumes ${ this.outcomes.describeWake(outcome.wakeAt) }: ${ outcome.reason }. Failing the step instead of waiting.`,
            'parked',
            label,
            jobId,
            'parked',
          );
      case 'pending':
        break;
      }
      if (this.now() + this.pollIntervalMs > deadline) {
        await this.stopQuietly(jobId);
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

  /**
   * Best-effort stop of a Desktop job the step is abandoning (quota park, park
   * past the deadline, timeout). Never throws: the step's own failure is what matters.
   */
  private async stopQuietly(jobId: string): Promise<void> {
    try {
      await this.tools.call('agents/stop_agent_job', { jobId });
    } catch (error) {
      console.warn(`[workflow-runner] could not stop abandoned agent job ${ jobId }:`, error instanceof Error ? error.message : String(error));
    }
  }

  private async poll(jobId: string, deadline: number): Promise<AgentJobOutcome> {
    let snapshot: unknown;
    try {
      snapshot = await this.tools.call('agents/check_agent_jobs', { jobId });
    } catch (error) {
      const missing = this.outcomes.fromLookupError(error, jobId);
      if (missing) return missing;
      throw error;
    }
    return this.outcomes.inspect(snapshot, jobId, 0, deadline);
  }
}

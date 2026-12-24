// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { setTimeout as delay } from 'node:timers/promises';

import { fetch as undiciFetch } from 'undici';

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

function findJob(value: any, jobId: string): any | null {
  if (!value || typeof value !== 'object') return null;
  if (value.jobId === jobId || value.id === jobId) return value;
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    const found = findJob(child, jobId);
    if (found) return found;
  }
  return null;
}

export class DesktopAgentLauncher {
  constructor(
    private readonly tools: WorkflowToolInvoker,
    private readonly wait: (milliseconds: number) => Promise<void> = delay,
  ) {}

  async run(agentId: string, prompt: string, label: string, nodeId?: string, occurrence = 0): Promise<{ output: unknown; threadId?: string }> {
    // `sulla-desktop` is the default Desktop persona, not an agent-definition
    // slug. Treat it exactly like an omitted selector.
    const task = agentId && agentId !== 'sulla-desktop' ? { prompt, agentId, label } : { prompt, label };
    const launched = await this.tools.call('spawn_agent', { tasks: [task] });
    const jobId = launched?.jobId ?? launched?.id;
    if (!jobId) throw new Error(`meta/spawn_agent did not return a job id: ${ JSON.stringify(launched) }`);

    while (true) {
      const snapshot = await this.tools.call('check_agent_jobs', { jobId }, 'agents');
      const job = this.jobRecord(snapshot, jobId, label);
      const status = this.terminalStatus(job);
      if (['completed', 'done', 'succeeded', 'returned'].includes(status)) {
        return {
          output: job.result?.output ?? job.output ?? job.result ?? job.summary ?? this.taskResult(job)?.output ?? snapshot,
          threadId: job.threadId ?? job.conversationId ?? this.taskResult(job)?.threadId,
        };
      }
      if (['failed', 'blocked', 'stopped', 'cancelled', 'error', 'lost'].includes(status)) {
        throw new Error(`Agent ${ label } ended ${ status }: ${ job.error ?? job.summary ?? this.taskResult(job)?.output ?? 'no detail' }`);
      }
      await this.wait(2_000);
    }
  }

  private jobRecord(snapshot: any, jobId: string, label: string): any {
    const job = findJob(snapshot, jobId);
    if (job) return job;

    if (this.isJobNotFound(snapshot, jobId)) {
      throw new Error(`Agent ${ label } job ${ jobId } was not found`);
    }

    // A direct by-id lookup may return the single record without an id field.
    // Do not mistake a list response or a record for a different id for that job.
    if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) && typeof snapshot.status === 'string') {
      const snapshotId = snapshot.jobId ?? snapshot.id;
      if (snapshotId === undefined) return snapshot;
    }

    throw new Error(`Agent ${ label } job ${ jobId } was not found`);
  }

  private isJobNotFound(snapshot: any, jobId: string): boolean {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      return typeof snapshot === 'string' && snapshot.toLowerCase().includes(jobId.toLowerCase()) && snapshot.toLowerCase().includes('not found');
    }
    const status = String(snapshot.status ?? '').toLowerCase().replace(/[_\s]+/g, '-');
    if (['not-found', 'notfound'].includes(status)) return true;
    const details = [snapshot.error, snapshot.message, snapshot.responseString]
      .filter((value): value is string => typeof value === 'string')
      .join('\n');
    return details.toLowerCase().includes(jobId.toLowerCase()) && details.toLowerCase().includes('not found');
  }

  private terminalStatus(job: any): string {
    const status = String(job?.status ?? '').toLowerCase();
    if (this.isTerminalStatus(status)) return status;

    const taskStatuses = [
      ...(Array.isArray(job?.tasks) ? job.tasks.map((task: any) => String(task?.status ?? '').toLowerCase()) : []),
      ...(Array.isArray(job?.results) ? job.results.map((result: any) => String(result?.status ?? '').toLowerCase()) : []),
    ].filter(value => value.length > 0);
    if (taskStatuses.length > 0 && taskStatuses.every(taskStatus => this.isTerminalStatus(taskStatus))) {
      return taskStatuses.find(taskStatus => ['failed', 'blocked', 'stopped', 'cancelled', 'error', 'lost'].includes(taskStatus))
        ?? taskStatuses[0];
    }
    return status;
  }

  private isTerminalStatus(status: string): boolean {
    return ['completed', 'done', 'succeeded', 'returned', 'failed', 'blocked', 'stopped', 'cancelled', 'error', 'lost'].includes(status);
  }

  private taskResult(job: any): { output?: unknown; threadId?: string } | undefined {
    const task = Array.isArray(job?.tasks) ? job.tasks[0] : undefined;
    const result = Array.isArray(job?.results) ? job.results[0] : undefined;
    const completion = task?.completion ?? result;
    if (!task && !result) return undefined;
    return {
      output: completion?.output ?? task?.result,
      threadId: completion?.threadId ?? task?.threadId,
    };
  }
}

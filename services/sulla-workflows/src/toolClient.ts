// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { setTimeout as delay } from 'node:timers/promises';

import { config } from './config.js';
import { META_TOOL_CATEGORIES } from './metaToolCategories.js';

function unwrap(value: any): any {
  let current = value;
  for (let i = 0; i < 8; i++) {
    if (current && typeof current === 'object' && 'result' in current) {
      current = current.result;
      continue;
    }
    if (typeof current === 'string') {
      try { current = JSON.parse(current); continue } catch { /* plain tool output */ }
    }
    break;
  }
  return current;
}

export class WorkflowToolClient {
  constructor(private readonly token: string) {}

  async call(tool: string, input: Record<string, unknown>, category?: string): Promise<any> {
    const slash = tool.indexOf('/');
    const resolvedCategory = slash > 0 ? tool.slice(0, slash) : category ?? META_TOOL_CATEGORIES[tool] ?? 'meta';
    const resolvedTool = slash > 0 ? tool.slice(slash + 1) : tool;
    const response = await fetch(`${ config.managerUrl }/internal/tools/${ encodeURIComponent(resolvedCategory) }/${ encodeURIComponent(resolvedTool) }`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ this.token }`,
      },
      body: JSON.stringify(input),
    });
    const json = await response.json().catch(() => response.ok ? { error: `non-JSON response (${ response.status })` } : null);
    if (!response.ok) {
      const error = json?.error;
      if (typeof error === 'string') throw new Error(error);
      if (typeof error?.message === 'string') throw new Error(error.message);
      throw new Error(`Tool ${ tool } failed with HTTP ${ response.status }`);
    }
    return unwrap(json);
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
      const job = findJob(snapshot, jobId) ?? snapshot;
      const status = String(job?.status ?? '').toLowerCase();
      if (['completed', 'done', 'succeeded'].includes(status)) {
        return {
          output: job.result?.output ?? job.output ?? job.result ?? job.summary ?? snapshot,
          threadId: job.threadId ?? job.conversationId,
        };
      }
      if (['failed', 'blocked', 'stopped', 'cancelled'].includes(status)) {
        throw new Error(`Agent ${ label } ended ${ status }: ${ job.error ?? job.summary ?? 'no detail' }`);
      }
      await this.wait(2_000);
    }
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs/promises';
import path from 'node:path';

import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';
import { loopbackOrigin } from '@pkg/utils/instance';

const console = Logging.background;
const DEFAULT_URL = loopbackOrigin('http', 30122);

export interface WorkflowRunStartResponse {
  executionId: string;
  runnerId: string;
  queued: boolean;
  deduplicated?: boolean;
}

export class WorkflowManagerClient {
  private lastHealth: { healthy: boolean; checkedAt: number } | null = null;
  private localToken: string | null = null;

  constructor(private readonly baseUrl = process.env.SULLA_WORKFLOW_MANAGER_URL ?? DEFAULT_URL) {}

  private async authorizationHeaders(): Promise<Record<string, string>> {
    if (!this.localToken) {
      const raw = JSON.parse(await fs.readFile(path.join(paths.appHome, 'chat-api-token.json'), 'utf8')) as { token?: unknown };
      if (typeof raw.token !== 'string' || Buffer.byteLength(raw.token) < 32) {
        throw new Error('Workflow manager local credential is unavailable');
      }
      this.localToken = raw.token;
    }
    return { Authorization: `Bearer ${ this.localToken }` };
  }

  async isHealthy(force = false): Promise<boolean> {
    if (!force && this.lastHealth && Date.now() - this.lastHealth.checkedAt < 2_000) return this.lastHealth.healthy;
    let healthy = false;
    try {
      const response = await fetch(`${ this.baseUrl }/healthz`, { signal: AbortSignal.timeout(1_000) });
      healthy = response.ok && (await response.json() as any).ok === true;
    } catch { /* container unavailable */ }
    this.lastHealth = { healthy, checkedAt: Date.now() };
    return healthy;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const auth = await this.authorizationHeaders();
    const response = await fetch(`${ this.baseUrl }${ path }`, {
      method,
      headers: body === undefined ? auth : { ...auth, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const json = await response.json().catch(() => ({})) as any;
    if (!response.ok) throw new Error(json.error ?? `Workflow manager returned HTTP ${ response.status }`);
    return json as T;
  }

  async startRun(input: Record<string, unknown>): Promise<WorkflowRunStartResponse> {
    return this.request<WorkflowRunStartResponse>('POST', '/v1/runs', input);
  }

  /** Direct in-process starts cannot participate in the manager's durable queue. */
  async assertInProcessAdmissionPermitted(): Promise<void> {
    const stored = await SullaSettingsModel.find('budgetPolicy').catch((error: unknown) => {
      if ((error as { code?: string })?.code === '42P01') return null;
      throw error;
    });
    const value = stored?.attributes.value;
    let policy: unknown = value;
    if (typeof value === 'string') {
      try { policy = JSON.parse(value) as unknown } catch { return }
    }
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return;
    const machine = (policy as Record<string, unknown>).machine;
    if (!machine || typeof machine !== 'object' || Array.isArray(machine)) return;
    const cap = (machine as Record<string, unknown>).max_concurrent_workers;
    if (typeof cap === 'number' && Number.isSafeInteger(cap) && cap >= 0) {
      throw new Error('Machine workflow admission requires the workflow manager; refusing an in-process start while a machine cap is configured.');
    }
  }

  logFallback(operation: string, error?: unknown): void {
    console.error(`[WorkflowManagerClient] CONTAINER UNAVAILABLE — falling back to in-process ${ operation }. ` +
      'This path exists for Desktop startup recovery only; schedules must never run in both places.', error ?? '');
  }
}

let instance: WorkflowManagerClient | null = null;
export function getWorkflowManagerClient(): WorkflowManagerClient {
  instance ??= new WorkflowManagerClient();
  return instance;
}

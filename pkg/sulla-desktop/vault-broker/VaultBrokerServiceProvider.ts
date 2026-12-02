// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { loopbackOrigin } from '@pkg/utils/instance';
import crypto from 'node:crypto';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import { LocalVaultApprovalClient } from './LocalVaultApprovalClient';
import { LocalVaultBrokerClient } from './index';
import { VaultBrokerError } from './VaultBrokerError';

const TOOLS_VAULT_ENDPOINT = 'https://sulla_vault:8787';
const DESKTOP_VAULT_ENDPOINT = loopbackOrigin('https', 30135);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PRINCIPAL_TTL_MS = 60_000;
const PRINCIPAL_LOOKUP_DEADLINE_MS = 15_000;

interface PendingPrincipalLookup {
  promise: Promise<string>;
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  settled: boolean;
}

export interface VaultBrokerIdentityContextInput {
  agentId: string; podId: string; credentialScope: NonNullable<ToolExecutionContext['credential_scope']>;
  requestId?: string; threadId?: string; jobId?: string; workflowExecutionId?: string; orgId?: string; signal?: AbortSignal;
}

/** Owns lazy broker construction and its per-runtime cached clients. */
export class VaultBrokerServiceProvider {
  private configuredBroker: LocalVaultBrokerClient | null | undefined;
  private configuredApproval: LocalVaultApprovalClient | null | undefined;
  private principalId: string | undefined;
  private principalExpiresAt = 0;
  private principalLookup: PendingPrincipalLookup | undefined;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly electronMain: () => boolean = () => Boolean(process.versions.electron) && (process as NodeJS.Process & { type?: string }).type === 'browser',
    private readonly principalLookupDeadlineMs = PRINCIPAL_LOOKUP_DEADLINE_MS,
  ) {}

  configureCredentialBroker(broker: LocalVaultBrokerClient | null): void { this.configuredBroker = broker; }

  getConfiguredCredentialBroker(): LocalVaultBrokerClient | null {
    if (this.configuredBroker !== undefined) return this.configuredBroker;
    const token = this.env.SULLA_VAULT_BROKER_TOKEN;
    const serviceId = this.env.SULLA_VAULT_BROKER_SERVICE_ID;
    if (token && serviceId) {
      if (serviceId !== 'sulla-tools') throw new Error('Vault broker service identity must be sulla-tools');
      this.configuredBroker = new LocalVaultBrokerClient(
        this.env.SULLA_VAULT_BROKER_URL ?? TOOLS_VAULT_ENDPOINT,
        { serviceId, serviceToken: token },
        (input, init) => import('./toolsTransport').then(runtime => runtime.toolsVaultFetch(input, init)),
        undefined,
        () => this.invalidatePrincipalCache(),
      );
    } else if (this.electronMain()) {
      const identity = async() => (await import('./desktopTransport')).loadDesktopBrokerIdentity();
      this.configuredBroker = new LocalVaultBrokerClient(
        DESKTOP_VAULT_ENDPOINT,
        identity,
        (input, init) => import('./desktopTransport').then(runtime => runtime.desktopVaultFetch(input, init)),
        (input, init) => import('./desktopTransport').then(runtime => runtime.desktopVaultTransport.fetchStream(input, init)),
        () => this.invalidatePrincipalCache(),
        async() => (await import('./desktopTransport')).loadDesktopApprovalIdentity(),
      );
    } else this.configuredBroker = null;
    return this.configuredBroker;
  }

  requireConfiguredCredentialBroker(): LocalVaultBrokerClient {
    const broker = this.getConfiguredCredentialBroker();
    if (!broker) throw new VaultBrokerError('vault_unavailable', 'Vault broker service identity is not configured', 503);
    return broker;
  }

  getConfiguredApprovalClient(): LocalVaultApprovalClient | null {
    if (this.configuredApproval !== undefined) return this.configuredApproval;
    if (!this.electronMain()) return this.configuredApproval = null;
    const identity = async() => (await import('./desktopTransport')).loadDesktopApprovalIdentity();
    const transport = (input: string, init?: RequestInit) => import('./desktopTransport').then(runtime => runtime.desktopVaultFetch(input, init));
    return this.configuredApproval = new LocalVaultApprovalClient(DESKTOP_VAULT_ENDPOINT, identity, transport);
  }

  async getLocalVaultPrincipalId(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw this.createAbortError(signal);
    if (this.principalId && this.principalExpiresAt > Date.now()) return this.principalId;
    this.invalidatePrincipalCache();
    return this.waitForCaller(this.getOrStartPrincipalLookup(), signal);
  }

  invalidatePrincipalCache(): void {
    this.principalId = undefined;
    this.principalExpiresAt = 0;
  }

  private getOrStartPrincipalLookup(): Promise<string> {
    if (this.principalLookup) return this.principalLookup.promise;
    let resolveLookup!: (principalId: string) => void;
    let rejectLookup!: (error: unknown) => void;
    const promise = new Promise<string>((resolve, reject) => { resolveLookup = resolve; rejectLookup = reject });
    void promise.catch(() => {});
    const pending: PendingPrincipalLookup = { promise, controller: new AbortController(), settled: false };
    this.principalLookup = pending;
    pending.timer = setTimeout(() => {
      if (pending.settled || this.principalLookup !== pending) return;
      pending.settled = true;
      this.principalLookup = undefined;
      const error = new VaultBrokerError('vault_unavailable', `Vault principal lookup timed out after ${ this.principalLookupDeadlineMs }ms`, 503);
      pending.controller.abort(error);
      rejectLookup(error);
    }, this.principalLookupDeadlineMs);
    if (typeof pending.timer === 'object' && pending.timer !== null && 'unref' in pending.timer) {
      (pending.timer as { unref?: () => void }).unref?.();
    }

    void this.loadLocalVaultPrincipalId(pending.controller.signal).then(principalId => {
      if (pending.settled || pending.controller.signal.aborted) return;
      if (this.principalLookup === pending) {
        this.principalId = principalId;
        this.principalExpiresAt = Date.now() + PRINCIPAL_TTL_MS;
      }
      pending.settled = true;
      if (pending.timer) clearTimeout(pending.timer);
      if (this.principalLookup === pending) this.principalLookup = undefined;
      resolveLookup(principalId);
    }, error => {
      if (pending.settled || pending.controller.signal.aborted) return;
      const e = error as { status?: number; code?: string };
      if (this.principalLookup === pending &&
        (e.status === 401 || e.status === 423 || e.code === 'vault_locked' || e.code === 'invalid_caller_identity')) {
        this.invalidatePrincipalCache();
      }
      pending.settled = true;
      if (pending.timer) clearTimeout(pending.timer);
      if (this.principalLookup === pending) this.principalLookup = undefined;
      rejectLookup(error);
    });

    return promise;
  }

  private waitForCaller<T>(shared: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return shared;
    if (signal.aborted) return Promise.reject(this.createAbortError(signal));
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(this.createAbortError(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
      shared.then(value => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      }, error => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      });
    });
  }

  private createAbortError(signal?: AbortSignal): Error {
    const reason = signal?.reason;
    if (reason instanceof Error && reason.name === 'AbortError') return reason;
    const error = new Error('Vault principal lookup was aborted', { cause: reason });
    error.name = 'AbortError';
    return error;
  }

  private async loadLocalVaultPrincipalId(signal: AbortSignal): Promise<string> {
    // The process-wide lookup is independent of the first caller's lifetime;
    // each caller may only cancel its own wait in waitForCaller(). The provider
    // controller bounds identity, transport, response body and validation.
    const status = await this.requireConfiguredCredentialBroker().status(signal);
    if (signal.aborted) throw this.createAbortError(signal);
    if (!status.unlocked) throw new VaultBrokerError('vault_locked', 'Vault is locked', 423);
    if (typeof status.principalId !== 'string' || !UUID_PATTERN.test(status.principalId)) {
      throw new VaultBrokerError('invalid_caller_identity', 'Vault did not return an authenticated local principal', 503);
    }
    return status.principalId;
  }

  async issueLocalBrokerContext(input: VaultBrokerIdentityContextInput): Promise<ToolExecutionContext> {
    if (!input.agentId.trim() || !input.podId.trim()) {
      throw new VaultBrokerError('invalid_caller_identity', 'Broker context requires trusted agent and pod identities', 401);
    }
    const now = Math.floor(Date.now() / 1000);
    return {
      v: 1, iss: 'sulla-desktop', aud: 'sulla-tools', sub: await this.getLocalVaultPrincipalId(input.signal),
      org_id: input.orgId, agent_id: input.agentId, pod_id: input.podId, thread_id: input.threadId,
      job_id: input.jobId, workflow_execution_id: input.workflowExecutionId,
      credential_scope: input.credentialScope, scopes: [], iat: now, exp: now + 300,
      jti: crypto.randomUUID(), request_id: input.requestId ?? crypto.randomUUID(),
    };
  }
}

export const configuredVaultBrokerProvider = new VaultBrokerServiceProvider();

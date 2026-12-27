// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import { issueCapabilityToken } from '@pkg/runtime/capabilityToken';
import type { ToolSession } from '@pkg/main/mcpToolSessions';
import { ContainerLifecycleLostError } from '../languagemodels/cliFaultRecovery';
import type { AgentContainerRuntimeBinding } from './AgentContainerRuntimeRegistry';
import type { LifecycleReuseCheckResult } from './AgentLifecycleLivenessVerifier';

export interface SessionLeaseFiles {
  replace(name: string, value: string): Promise<void>;
  remove(name: string): Promise<void>;
}

/**
 * One issuer per container lifecycle. Only the session registry supplies the issuance generation.
 *
 * Every token it signs carries `lifecycle: 'agent-container'`, the lifecycle
 * id as `jti` and the run nonce as `lifecycle_run`, so verifiers accept it only
 * while that run of the lifecycle is live (see
 * LauncherCapabilityLiveSet); closing the lifecycle is what ends the token.
 * `ttlMs` only sets `exp` and is lifecycle-length (AgentContainerLauncher
 * LAUNCHER_CAPABILITY_LIFETIME_MS), so it never ends a live agent, including a
 * v1 launcher token that is never re-signed or a turn spanning the signing
 * time. The launcher token is still re-signed on the use path (each process
 * lease prepared for a provider turn) once half of that bound has passed.
 */
export class ContainerSessionLeases {
  private readonly processes = new Set<string>();
  private pending: Promise<void> = Promise.resolve();
  private closed = false;
  private launcher?: { id: string; owned: () => boolean };
  private launcherSignedAt = 0;
  expiresAt = 0;

  constructor(
    private readonly binding: AgentContainerRuntimeBinding,
    private readonly sessions: { peekToolSession(id: string): ToolSession | null; revokeSession(id: string): void; ownLauncherSession(id: string): () => boolean },
    private readonly scopes: string[],
    private readonly lifecycleId: string,
    private readonly signingKey: Buffer,
    private readonly ttlMs: number,
    private readonly files: SessionLeaseFiles,
    private readonly version: '1' | '2' = '2',
    private readonly ceiling = Infinity,
    /** Nonce of this lifecycle run (LauncherCapabilityLiveSet); absent = tokens never verify. */
    private readonly lifecycleRun?: string,
    /** Optional reuse liveness check (memory + Redis mirror + container state). */
    private readonly verifyLiveness?: () => Promise<LifecycleReuseCheckResult>,
    /** Optional lifecycle close hook invoked before throwing ContainerLifecycleLostError. */
    private readonly onLifecycleLost?: (reason: string) => Promise<unknown>,
  ) {}

  get transportVersion(): '1' | '2' { return this.version }

  get isClosed(): boolean { return this.closed }

  ownsLauncher(id: string): boolean {
    return !this.closed && this.launcher?.id === id && this.launcher.owned();
  }

  /** Establish the single launcher default. Process leases never acquire ownership. */
  issue(id: string): string {
    if (this.launcher && (this.launcher.id !== id || !this.launcher.owned())) throw new Error('Launcher session not owned');
    const token = this.sign(id);
    this.launcher ??= { id, owned: this.sessions.ownLauncherSession(id) };
    this.launcherSignedAt = Date.now();
    return token;
  }

  private sign(id: string): string {
    const session = this.sessions.peekToolSession(id);
    const ctx = session?.executionContext;
    const b = this.binding;
    const now = Math.floor(Date.now() / 1000);
    if (this.closed || !session || !ctx?.jti || ctx.pod_id !== b.podId || ctx.sub !== b.subject ||
        ctx.org_id !== b.orgId || ctx.agent_id !== b.agentId || ctx.job_id !== b.jobId ||
        ctx.task_index !== b.taskIndex || ctx.thread_id !== b.threadId || ctx.device_id !== b.deviceId) {
      throw new Error('No live tool session for this container lease');
    }
    // exp is lifecycle-length, not a real bound. The real bound is liveness: verifiers accept
    // the token only while its jti and lifecycle_run are the live run (LauncherCapabilityLiveSet).
    const lifetimeSeconds = Math.ceil(this.ttlMs / 1000);
    const exp = Math.min(this.ceiling, now + lifetimeSeconds);
    if (exp <= now) throw new Error('Container tool session expired');
    this.expiresAt = Math.max(this.expiresAt, exp);
    // The v2 generation binds ordinary CLI traffic; signing must never grant Clerk.
    return issueCapabilityToken({
      sub: b.subject, org_id: b.orgId, agent_id: b.agentId, pod_id: b.podId, thread_id: b.threadId,
      job_id: b.jobId, task_index: b.taskIndex, device_id: b.deviceId, scopes: this.scopes, lifecycle: 'agent-container',
      ...(this.version === '2' ? { tool_session_generation: ctx.jti } : {}), jti: this.lifecycleId,
      ...(this.lifecycleRun ? { lifecycle_run: this.lifecycleRun } : {}),
      expiresInSeconds: exp - now, lifetimeCapSeconds: lifetimeSeconds,
    }, this.signingKey);
  }

  private file(id: string): string {
    return 'LEASE_' + createHash('sha256').update(id).digest('hex').toUpperCase();
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  async prepare(id: string): Promise<void> {
    if (this.closed) {
      throw new ContainerLifecycleLostError(new Error('Container session leases are closed'));
    }
    // Verify before entering the serialized queue so onLifecycleLost -> close() -> leases.close()
    // cannot deadlock awaiting `this.pending`.
    if (this.verifyLiveness) {
      const check = await this.verifyLiveness();
      if (!check.reusable) {
        const reason = check.reason ?? 'capability-liveness-lost';
        const detail = check.detail ? ` (${ check.detail })` : '';
        await this.onLifecycleLost?.(reason).catch(() => undefined);
        throw new ContainerLifecycleLostError(
          new Error(`Agent container capability liveness lost: ${ reason }${ detail }`),
        );
      }
    }
    return this.enqueue(async() => {
      if (this.closed) {
        throw new ContainerLifecycleLostError(new Error('Container session leases are closed'));
      }
      const lease = this.sign(id);
      this.processes.add(id);
      await this.files.replace(this.file(id), lease);
      // A failed refresh never fails this turn's lease; the next prepared turn tries again.
      await this.refreshLauncher().catch(() => undefined);
    });
  }

  /**
   * Use-path re-sign of the launcher default: a provider turn is starting, so
   * once half of the exp bound has passed write a fresh launcher token. No
   * timer; an agent that keeps taking turns never reaches the bound.
   */
  private async refreshLauncher(): Promise<void> {
    const launcher = this.launcher;
    if (this.closed || !launcher || !launcher.owned() || Date.now() - this.launcherSignedAt < this.ttlMs / 2) return;
    const token = this.sign(launcher.id);
    await this.files.replace('SULLA_API_TOKEN', token);
    this.launcherSignedAt = Date.now();
  }

  retire(id: string): Promise<void> {
    return this.enqueue(async() => {
      if (!this.processes.has(id)) return;
      await this.files.remove(this.file(id));
      this.processes.delete(id);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    // A call already held at Decide must lose its session even before guest I/O drains.
    if (this.launcher?.owned()) this.sessions.revokeSession(this.launcher.id);
    for (const id of this.processes) this.sessions.revokeSession(id);
    await this.pending;
    this.processes.clear(); // The lifecycle removes the entire private directory.
  }
}

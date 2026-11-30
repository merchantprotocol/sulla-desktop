// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import type { ToolExecutionContext } from '../tools/executionContext';
import type { ToolExecutionTarget } from '../tools/executionTargets';
import type { BaseThreadState } from '../nodes/Graph';

/** Builds a session's capability from its explicit container binding, falling back only to ALS. */
export class ContainerExecutionContextFactory {
  constructor(private readonly runtime: () => AgentContainerRuntimeBinding | undefined = () => currentAgentContainerRuntime()) {}
  create(state: BaseThreadState, ttlMs: number, binding?: AgentContainerRuntimeBinding): ToolExecutionContext | undefined {
    const runtime = binding ?? this.runtime();
    if (!runtime) return undefined;
    const allowed = (state.metadata as { allowedToolNames?: string[] }).allowedToolNames ?? [];
    const now = Math.floor(Date.now() / 1000);
    return {
      v: 1, iss: 'sulla-desktop', aud: 'sulla-tools', sub: runtime.subject,
      org_id: runtime.orgId, agent_id: runtime.agentId, pod_id: runtime.podId,
      thread_id: runtime.threadId, job_id: runtime.jobId, device_id: runtime.deviceId,
      scopes: allowed.length === 0 || allowed.includes('exec') ? ['*'] : [...allowed],
      iat: now, exp: now + Math.ceil(ttlMs / 1000), jti: crypto.randomUUID(), request_id: crypto.randomUUID(),
    };
  }
}

export interface AgentContainerRuntimeBinding {
  podId: string;
  subject: string;
  orgId?: string;
  agentId?: string;
  jobId: string;
  threadId?: string;
  deviceId: string;
  workspacePath: string;
  /** Inventory protects files from cleanup but has no live Desktop-owned capability bridge. */
  origin?: 'desktop' | 'inventory';
}
export interface AgentContainerRuntimeSupervisor { liveBindings(): Promise<AgentContainerRuntimeBinding[]>; }

/** Injectible owner of container bindings and fail-closed boot rehydration. */
export class AgentContainerRuntimeRegistry {
  private readonly bindings = new Map<string, AgentContainerRuntimeBinding>();
  private readonly activeRuntime = new AsyncLocalStorage<AgentContainerRuntimeBinding>();
  private rehydrated: Promise<void> = Promise.resolve();
  private rebindPending = true;
  constructor(private readonly supervisor?: AgentContainerRuntimeSupervisor) {}
  rehydrate(): Promise<void> {
    if (!this.supervisor) throw new Error('Agent container runtime supervisor is not configured');
    this.rebindPending = true;
    this.rehydrated = this.supervisor.liveBindings().then(bindings => {
      // Merge inventory with registrations created while Docker inspection was in flight.
      for (const binding of bindings) if (!this.bindings.has(binding.podId)) this.bindings.set(binding.podId, binding);
      this.rebindPending = false;
    });
    return this.rehydrated;
  }
  ready(): Promise<void> { return this.rehydrated; }
  /** Tri-state liveness: undefined protects tasks while restart rebind is pending. */
  probe(jobId?: string, threadId?: string, origin?: AgentContainerRuntimeBinding['origin']): boolean | undefined {
    if (this.has(jobId, threadId, origin)) return true;
    return this.rebindPending ? undefined : false;
  }
  /** Immutable cleanup/read-model snapshot; pending rehydration remains fail-closed. */
  snapshot(): { ready: boolean; bindings: AgentContainerRuntimeBinding[] } {
    return { ready: !this.rebindPending, bindings: Array.from(this.bindings.values()).map(binding => ({ ...binding })) };
  }

  withRuntime<T>(binding: AgentContainerRuntimeBinding, action: () => T): T { return this.activeRuntime.run(binding, action); }
  /**
   * Run Desktop-owned control-plane work (fixed arguments, no agent input) in the VM
   * even when called from a container-bound graph turn. Agent tool execution must
   * never use this; it stays confined to its container.
   */
  withoutRuntime<T>(action: () => T): T { return this.activeRuntime.exit(action); }
  has(jobId?: string, threadId?: string, origin?: AgentContainerRuntimeBinding['origin']): boolean {
    return Array.from(this.bindings.values()).some(binding => (!jobId || binding.jobId === jobId) &&
      (!threadId || binding.threadId === threadId) && (!origin || (binding.origin ?? 'desktop') === origin));
  }
  current(): AgentContainerRuntimeBinding | undefined { return this.activeRuntime.getStore(); }
  register(binding: AgentContainerRuntimeBinding): () => void {
    const owned = { ...binding, origin: 'desktop' as const };
    this.bindings.set(owned.podId, owned);
    return () => { if (this.bindings.get(owned.podId) === owned) this.bindings.delete(owned.podId) };
  }
  require(ctx: ToolExecutionContext): AgentContainerRuntimeBinding {
    // `reason` is a safe, non-secret code for diagnostics when a binding is refused.
    const binding = this.bindings.get(ctx.pod_id ?? ''); if (!binding) throw Object.assign(new Error('Agent tool context is not bound to a live container'), { reason: 'container_not_registered' });
    if (binding.origin === 'inventory') throw Object.assign(new Error('Agent tool context has no live Desktop capability owner'), { reason: 'container_owner_not_rehydrated' });
    if (ctx.sub !== binding.subject || ctx.org_id !== binding.orgId || ctx.agent_id !== binding.agentId || ctx.job_id !== binding.jobId || ctx.thread_id !== binding.threadId || ctx.device_id !== binding.deviceId) throw Object.assign(new Error('Agent tool context is not bound to this live container job'), { reason: 'container_job_mismatch' });
    return binding;
  }
  forExecution(ctx: ToolExecutionContext, target: ToolExecutionTarget | undefined): AgentContainerRuntimeBinding | undefined { return target === 'agent-local' && ctx.pod_id ? this.require(ctx) : undefined; }
}

class DeferredAgentContainerRuntimeSupervisor implements AgentContainerRuntimeSupervisor {
  private source?: AgentContainerRuntimeSupervisor;
  configure(source: AgentContainerRuntimeSupervisor): void { this.source = source }
  liveBindings(): Promise<AgentContainerRuntimeBinding[]> {
    if (!this.source) throw new Error('Agent container runtime supervisor is not configured');
    return this.source.liveBindings();
  }
}
const deferredSupervisor = new DeferredAgentContainerRuntimeSupervisor();
export const agentContainerRuntimeRegistry = new AgentContainerRuntimeRegistry(deferredSupervisor);
export const configureAgentContainerRuntimeSupervisor = (supervisor: AgentContainerRuntimeSupervisor) => deferredSupervisor.configure(supervisor);
export const rehydrateAgentContainerRuntimes = () => agentContainerRuntimeRegistry.rehydrate();
export const awaitAgentContainerRuntimeRehydration = () => agentContainerRuntimeRegistry.ready();
export const withAgentContainerRuntime = <T>(binding: AgentContainerRuntimeBinding, action: () => T) => agentContainerRuntimeRegistry.withRuntime(binding, action);
export const withoutAgentContainerRuntime = <T>(action: () => T) => agentContainerRuntimeRegistry.withoutRuntime(action);
export const hasAgentContainerRuntime = (jobId?: string, threadId?: string) => agentContainerRuntimeRegistry.has(jobId, threadId);
export const probeAgentContainerRuntime = (jobId?: string, threadId?: string, origin?: AgentContainerRuntimeBinding['origin']) => agentContainerRuntimeRegistry.probe(jobId, threadId, origin);
export const snapshotAgentContainerRuntimes = () => agentContainerRuntimeRegistry.snapshot();
export const currentAgentContainerRuntime = () => agentContainerRuntimeRegistry.current();
export const registerAgentContainerRuntime = (binding: AgentContainerRuntimeBinding) => agentContainerRuntimeRegistry.register(binding);
export const containerRuntimeForExecution = (ctx: ToolExecutionContext, target: ToolExecutionTarget | undefined) => agentContainerRuntimeRegistry.forExecution(ctx, target);

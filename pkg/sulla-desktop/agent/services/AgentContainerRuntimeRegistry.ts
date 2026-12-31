// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentContainerExecTarget } from './AgentContainerExecTarget';
import type { ContainerSessionLeases } from './ContainerSessionLeases';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import type { ToolExecutionContext } from '../tools/executionContext';
import type { ToolExecutionTarget } from '../tools/executionTargets';
import type { BaseThreadState } from '../nodes/Graph';
import type { ProviderBridgeLeasePool } from './ProviderBridgeLeasePool';
import { DecisionAskerJobId } from '../../shared/DecisionAskerJobId';
import { AgentDefinitionToolPolicy } from './AgentDefinitionToolPolicy';
import { agentContainerOwnershipGuard } from './AgentContainerOwnership';

/** Builds a session's capability from its explicit container binding, falling back only to ALS. */
export class ContainerExecutionContextFactory {
  constructor(
    private readonly runtime: () => AgentContainerRuntimeBinding | undefined = () => currentAgentContainerRuntime(),
    private readonly toolPolicy = new AgentDefinitionToolPolicy(),
    private readonly ownership = agentContainerOwnershipGuard,
  ) {}
  create(state: BaseThreadState, ttlMs: number, binding?: AgentContainerRuntimeBinding): ToolExecutionContext | undefined {
    const runtime = binding ?? this.runtime();
    if (!runtime) return undefined;
    // An explicit binding is the launcher's own authority; only the ambient (ALS) fallback can leak across conversations.
    if (!binding) this.ownership.assertOwns(state, runtime);
    const now = Math.floor(Date.now() / 1000);
    return {
      v: 1, iss: 'sulla-desktop', aud: 'sulla-tools', sub: runtime.subject,
      org_id: runtime.orgId, agent_id: runtime.agentId, pod_id: runtime.podId,
      thread_id: runtime.threadId, job_id: runtime.jobId, task_index: runtime.taskIndex, device_id: runtime.deviceId,
      scopes: this.toolPolicy.scopes(state.metadata),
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
  taskIndex?: number;
  threadId?: string;
  deviceId: string;
  workspacePath: string;
  /** Inventory protects files from cleanup but has no live Desktop-owned capability bridge. */
  origin?: 'desktop' | 'inventory';
  /** Set only for ordinary chat containers launched by Desktop. */
  desktopChat?: true;
  /**
   * Shared-workspace sessions only. `podId` is then a virtual per-session id
   * (`sulla-wss-<jobId>-<taskIndex>`), unique per agent, so registration,
   * leases and tool sessions stay one per agent; commands run in
   * `exec.container` at `exec.workdir` with `exec.env`.
   */
  exec?: AgentContainerExecTarget;
  /** An older single-agent container whose saved env its own CLI refuses (AgentSessionDirectory.namesDefault). */
  dropSessionDirEnv?: true;
}
export interface AgentContainerRuntimeSupervisor {
  liveBindings(): Promise<AgentContainerRuntimeBinding[]>;
}

/** Injectible owner of container bindings and fail-closed boot rehydration. */
export class AgentContainerRuntimeRegistry {
  private readonly bindings = new Map<string, AgentContainerRuntimeBinding>();
  private readonly launchedBindings = new WeakMap<AgentContainerRuntimeBinding, AgentContainerRuntimeBinding>();
  private readonly invalidationListeners = new WeakMap<AgentContainerRuntimeBinding, Set<() => void>>();
  // Keep signing authority out of serializable runtime bindings and snapshots.
  private readonly leases = new WeakMap<AgentContainerRuntimeBinding, ContainerSessionLeases>();
  private readonly providerBridgePools = new WeakMap<AgentContainerRuntimeBinding, ProviderBridgeLeasePool>();
  private readonly providerBridgeEndpoints = new WeakMap<AgentContainerRuntimeBinding, string>();
  // Bindings rebuilt from Docker inventory after a restart. They never get a
  // signing issuer: the capability live set starts empty, so any token signed
  // for them could never verify. Their calls only pass the caller-expiry check.
  private readonly recovered = new WeakSet<AgentContainerRuntimeBinding>();
  sessionLeases(binding: AgentContainerRuntimeBinding) {
    return this.leases.get(binding);
  }

  /** Attach one job's lease pool after startup; the pool remains outside serializable runtime bindings. */
  registerProviderBridgePool(binding: AgentContainerRuntimeBinding, pool: ProviderBridgeLeasePool, endpoint: string): () => void {
    const owned = this.launchedBindings.get(binding);
    if (!owned || this.bindings.get(binding.podId) !== owned) throw new Error('Cannot register a bridge pool for an inactive container');
    this.providerBridgePools.set(binding, pool);
    this.providerBridgePools.set(owned, pool);
    this.providerBridgeEndpoints.set(binding, endpoint);
    this.providerBridgeEndpoints.set(owned, endpoint);
    return () => {
      if (this.providerBridgePools.get(binding) === pool) this.providerBridgePools.delete(binding);
      if (this.providerBridgePools.get(owned) === pool) this.providerBridgePools.delete(owned);
      if (this.providerBridgeEndpoints.get(binding) === endpoint) this.providerBridgeEndpoints.delete(binding);
      if (this.providerBridgeEndpoints.get(owned) === endpoint) this.providerBridgeEndpoints.delete(owned);
    };
  }

  providerBridgePool(binding: AgentContainerRuntimeBinding): ProviderBridgeLeasePool | undefined {
    return this.providerBridgePools.get(binding);
  }

  providerBridgeEndpoint(binding: AgentContainerRuntimeBinding): string | undefined {
    return this.providerBridgeEndpoints.get(binding);
  }

  /** A displaced binding can still have an issuer until its cleanup runs. It no longer owns this pod. */
  launcherTransportVersion(binding: AgentContainerRuntimeBinding, sessionId: string): '1' | '2' | undefined {
    const live = this.bindings.get(binding.podId);
    const leases = this.leases.get(binding);
    return live && leases?.ownsLauncher(sessionId) && this.leases.get(live) === leases ? leases.transportVersion : undefined;
  }

  private readonly activeRuntime = new AsyncLocalStorage<AgentContainerRuntimeBinding>();
  private rehydrated: Promise<void> = Promise.resolve();
  private rebindPending = true;
  constructor(private readonly supervisor?: AgentContainerRuntimeSupervisor) {}
  rehydrate(): Promise<void> {
    if (!this.supervisor) throw new Error('Agent container runtime supervisor is not configured');
    this.rebindPending = true;
    this.rehydrated = this.supervisor.liveBindings().then(bindings => {
      // Merge inventory with registrations created while Docker inspection was in flight.
      for (const binding of bindings) if (!this.bindings.has(binding.podId)) {
        this.bindings.set(binding.podId, binding);
        this.recovered.add(binding);
      }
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

  ownsCurrentDesktopChat(threadId: string): boolean {
    const binding = this.current();
    if (!binding) return false;
    const registration = this.launchedBindings.get(binding);
    return Boolean(registration && binding.desktopChat && binding.threadId === threadId && binding.jobId === DecisionAskerJobId.forTopLevelChat(threadId) &&
      this.bindings.get(binding.podId) === registration);
  }

  /** True when executing inside any live Desktop-launched agent container (chat or delegated worker) for this thread or its stamped owner thread. */
  ownsCurrentContainer(threadId?: string, ownerThreadId?: string): boolean {
    const binding = this.current();
    if (!binding) return false;
    const registration = this.launchedBindings.get(binding);
    const expectedThreadId = ownerThreadId ?? threadId;
    return Boolean(registration && (!expectedThreadId || !binding.threadId || binding.threadId === expectedThreadId) &&
      this.bindings.get(binding.podId) === registration);
  }

  register(binding: AgentContainerRuntimeBinding, leases?: ContainerSessionLeases): () => void {
    const owned = { ...binding, origin: 'desktop' as const };
    const previous = this.bindings.get(owned.podId);
    if (previous) {
      this.providerBridgePools.delete(previous);
      this.providerBridgeEndpoints.delete(previous);
      this.invalidate(previous);
    }
    this.bindings.set(owned.podId, owned);
    this.launchedBindings.set(binding, owned);
    // The launcher enters its own object; dispatch enters the registered copy. Both resolve the same leases.
    if (leases) { this.leases.set(binding, leases); this.leases.set(owned, leases); }
    return () => {
      this.launchedBindings.delete(binding);
      this.leases.delete(binding); this.leases.delete(owned);
      this.providerBridgePools.delete(binding); this.providerBridgePools.delete(owned);
      this.providerBridgeEndpoints.delete(binding); this.providerBridgeEndpoints.delete(owned);
      if (this.bindings.get(owned.podId) === owned) {
        this.bindings.delete(owned.podId);
        this.invalidate(owned);
      }
    };
  }

  /** Subscribe to replacement or removal of this exact live pod registration. */
  watchInvalidation(binding: AgentContainerRuntimeBinding, listener: () => void): () => void {
    if (this.bindings.get(binding.podId) !== binding) { listener(); return () => {} }
    const listeners = this.invalidationListeners.get(binding) ?? new Set<() => void>();
    listeners.add(listener);
    this.invalidationListeners.set(binding, listeners);
    return () => listeners.delete(listener);
  }

  private invalidate(binding: AgentContainerRuntimeBinding): void {
    const listeners = this.invalidationListeners.get(binding);
    if (!listeners) return;
    this.invalidationListeners.delete(binding);
    for (const listener of listeners) {
      try { listener() } catch { /* A faulty observer cannot block revocation. */ }
    }
  }

  require(ctx: ToolExecutionContext): AgentContainerRuntimeBinding {
    // `reason` is a safe, non-secret code for diagnostics when a binding is refused.
    const binding = this.bindings.get(ctx.pod_id ?? ''); if (!binding) throw Object.assign(new Error('Agent tool context is not bound to a live container'), { reason: 'container_not_registered' });
    if (binding.origin === 'inventory') throw Object.assign(new Error('Agent tool context has no live Desktop capability owner'), { reason: 'container_owner_not_rehydrated' });
    if (ctx.sub !== binding.subject || ctx.org_id !== binding.orgId || ctx.agent_id !== binding.agentId || ctx.job_id !== binding.jobId || ctx.thread_id !== binding.threadId || ctx.device_id !== binding.deviceId) throw Object.assign(new Error('Agent tool context is not bound to this live container job'), { reason: 'container_job_mismatch' });
    return binding;
  }
  /** Forwarded agent-local work must enter the caller's registered, verified container; never the shared VM. */
  forForwardedExecution(ctx: ToolExecutionContext | undefined, target: ToolExecutionTarget | undefined): AgentContainerRuntimeBinding | undefined {
    if (target !== 'agent-local') return undefined;
    if (!ctx?.pod_id) throw Object.assign(new Error('Agent-local tools run only inside the calling agent container'), { reason: 'container_runtime_required' });
    return this.forExecution(ctx, target);
  }
  forExecution(ctx: ToolExecutionContext, target: ToolExecutionTarget | undefined): AgentContainerRuntimeBinding | undefined {
    if (target !== 'agent-local' || !ctx.pod_id) return undefined;
    const binding = this.require(ctx);
    if (!this.recovered.has(binding)) return binding;
    if (ctx.task_index !== binding.taskIndex || !Number.isFinite(ctx.exp) || ctx.exp <= Math.floor(Date.now() / 1000)) {
      throw new Error('Invalid identity or expiry for recovered container');
    }
    return binding;
  }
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
export const registerAgentContainerRuntime = (binding: AgentContainerRuntimeBinding, leases?: ContainerSessionLeases) => agentContainerRuntimeRegistry.register(binding, leases);
export const containerRuntimeForExecution = (ctx: ToolExecutionContext, target: ToolExecutionTarget | undefined) => agentContainerRuntimeRegistry.forExecution(ctx, target);
export const containerRuntimeForForwardedExecution = (ctx: ToolExecutionContext | undefined, target: ToolExecutionTarget | undefined) => agentContainerRuntimeRegistry.forForwardedExecution(ctx, target);

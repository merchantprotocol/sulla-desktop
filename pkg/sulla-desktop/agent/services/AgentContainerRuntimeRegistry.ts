// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ContainerSessionLeases } from './ContainerSessionLeases';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import type { ToolExecutionContext } from '../tools/executionContext';
import type { ToolExecutionTarget } from '../tools/executionTargets';
import type { BaseThreadState } from '../nodes/Graph';
import { AgentDefinitionToolPolicy } from './AgentDefinitionToolPolicy';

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
    this.ownership.assertOwns(state, runtime);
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

/** A provider turn for one graph state found another conversation's container runtime ambient. */
export class AgentContainerOwnershipError extends Error {
  constructor(readonly detail: { stateThreadId?: string; runtimeThreadId?: string; runtimeJobId?: string; podId?: string }) {
    super(`Agent turn for thread ${ detail.stateThreadId } refused: ambient container runtime belongs to thread ${ detail.runtimeThreadId } (job ${ detail.runtimeJobId })`);
    this.name = 'AgentContainerOwnershipError';
  }
}

/**
 * In-process child graphs (subconscious observers/summarizers, workflow Playbook sub-agents and the
 * ExecWorker sessions bound to them) run inside their parent conversation's container on purpose.
 * Their constructors stamp metadata.containerOwnerThreadId with the conversation that owns the container.
 */
export class AgentContainerOwnerStamp {
  /** The conversation whose container this state may use: an explicit owner wins, then its own thread. */
  ownerOf(metadata: unknown): string | undefined {
    const meta = (metadata ?? {}) as { containerOwnerThreadId?: unknown; threadId?: unknown; conversationId?: unknown };
    for (const value of [meta.containerOwnerThreadId, meta.threadId, meta.conversationId]) {
      if (typeof value === 'string' && value) return value;
    }
    return undefined;
  }
  /** Stamps a child state's metadata with its parent's owner (transitive through nested children). */
  stamp(childMetadata: Record<string, unknown>, parentMetadata: unknown): void {
    const owner = this.ownerOf(parentMetadata);
    if (owner) childMetadata.containerOwnerThreadId = owner;
  }
}
export const agentContainerOwnerStamp = new AgentContainerOwnerStamp();

/**
 * Fail-closed check that a container runtime belongs to the graph state that wants to use it.
 * Accepts the runtime's own thread, or a child graph whose stamped owner (or, for subconscious
 * graphs, parentConversationId) is that thread. A state or binding with no threadId at all is let
 * through for compatibility with pre-binding callers; that bypass is logged so it stays visible.
 */
export class AgentContainerOwnershipGuard {
  constructor(
    private readonly onMismatch: (error: AgentContainerOwnershipError) => void = error => console.error(`[AgentContainerIsolation] ${ error.message }`),
    private readonly onUnverifiable: (message: string) => void = message => console.debug(`[AgentContainerIsolation] ${ message }`),
  ) {}
  assertOwns(state: BaseThreadState | undefined, runtime: AgentContainerRuntimeBinding | undefined): void {
    if (!state || !runtime) return;
    const meta = (state.metadata ?? {}) as { threadId?: unknown; containerOwnerThreadId?: unknown; parentConversationId?: unknown };
    const stateThreadId = this.text(meta.threadId);
    if (!stateThreadId || !runtime.threadId) {
      this.onUnverifiable(`ownership unverifiable (state thread ${ stateThreadId ?? 'none' }, runtime thread ${ runtime.threadId ?? 'none' }, pod ${ runtime.podId }); allowed`);
      return;
    }
    if (stateThreadId === runtime.threadId) return;
    if (this.text(meta.containerOwnerThreadId) === runtime.threadId) return;
    if (this.text(meta.parentConversationId) === runtime.threadId) return;
    const error = new AgentContainerOwnershipError({ stateThreadId, runtimeThreadId: runtime.threadId, runtimeJobId: runtime.jobId, podId: runtime.podId });
    try { this.onMismatch(error) } catch { /* logging must never mask the refusal */ }
    throw error;
  }
  private text(value: unknown): string | undefined {
    return typeof value === 'string' && value ? value : undefined;
  }
}
export const agentContainerOwnershipGuard = new AgentContainerOwnershipGuard();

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
}
export interface AgentContainerRuntimeSupervisor {
  liveBindings(): Promise<AgentContainerRuntimeBinding[]>;
  recoveredLeases?(binding: AgentContainerRuntimeBinding, caller?: ToolExecutionContext): ContainerSessionLeases | undefined;
}

/** Injectible owner of container bindings and fail-closed boot rehydration. */
export class AgentContainerRuntimeRegistry {
  private readonly bindings = new Map<string, AgentContainerRuntimeBinding>();
  private readonly launchedBindings = new WeakMap<AgentContainerRuntimeBinding, AgentContainerRuntimeBinding>();
  private readonly invalidationListeners = new WeakMap<AgentContainerRuntimeBinding, Set<() => void>>();
  // Keep signing authority out of serializable runtime bindings and snapshots.
  private readonly leases = new WeakMap<AgentContainerRuntimeBinding, ContainerSessionLeases>();
  // Only recovered dispatches need a caller-bounded issuer. Ordinary workers never request it.
  private readonly recovered = new WeakSet<AgentContainerRuntimeBinding>();
  private readonly dispatches = new WeakMap<AgentContainerRuntimeBinding, { binding: AgentContainerRuntimeBinding; caller: ToolExecutionContext }>();
  sessionLeases(binding: AgentContainerRuntimeBinding) {
    const dispatch = this.dispatches.get(binding);
    if (dispatch) {
      if (this.bindings.get(dispatch.binding.podId) !== dispatch.binding) throw new Error('Recovered container binding changed');
      return this.supervisor?.recoveredLeases?.(dispatch.binding, dispatch.caller);
    }
    return this.leases.get(binding) ?? this.supervisor?.recoveredLeases?.(binding);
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
    return Boolean(registration && binding.desktopChat && binding.threadId === threadId && binding.jobId === `chat-${ threadId }` &&
      this.bindings.get(binding.podId) === registration);
  }

  /** True when executing inside any live Desktop-launched agent container (chat or delegated worker) for this thread. */
  ownsCurrentContainer(threadId?: string): boolean {
    const binding = this.current();
    if (!binding) return false;
    const registration = this.launchedBindings.get(binding);
    return Boolean(registration && (!threadId || !binding.threadId || binding.threadId === threadId) &&
      this.bindings.get(binding.podId) === registration);
  }

  register(binding: AgentContainerRuntimeBinding, leases?: ContainerSessionLeases): () => void {
    const owned = { ...binding, origin: 'desktop' as const };
    const previous = this.bindings.get(owned.podId);
    if (previous) this.invalidate(previous);
    this.bindings.set(owned.podId, owned);
    this.launchedBindings.set(binding, owned);
    // The launcher enters its own object; dispatch enters the registered copy. Both resolve the same leases.
    if (leases) { this.leases.set(binding, leases); this.leases.set(owned, leases); }
    return () => {
      this.launchedBindings.delete(binding);
      this.leases.delete(binding); this.leases.delete(owned);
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
    // Never share a caller-bounded authority with a different concurrent dispatch.
    const dispatch = { ...binding };
    this.dispatches.set(dispatch, { binding, caller: structuredClone(ctx) });
    return dispatch;
  }
}

class DeferredAgentContainerRuntimeSupervisor implements AgentContainerRuntimeSupervisor {
  private source?: AgentContainerRuntimeSupervisor;
  recoveredLeases(binding: AgentContainerRuntimeBinding, caller?: ToolExecutionContext) {
    return this.source?.recoveredLeases?.(binding, caller);
  }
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

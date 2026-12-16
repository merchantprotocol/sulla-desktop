// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Kept apart from AgentContainerRuntimeRegistry so callers that only need the ownership check
// do not depend on the registry's ALS module (which many specs replace with partial mocks).
import type { AgentContainerRuntimeBinding } from './AgentContainerRuntimeRegistry';
import type { BaseThreadState } from '../nodes/Graph';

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
 * graphs only, parentConversationId) is that thread. A state or binding with no threadId at all is let
 * through for compatibility with pre-binding callers; that bypass is logged at warn so it stays visible.
 */
export class AgentContainerOwnershipGuard {
  static readonly SUBCONSCIOUS_THREAD_PREFIX = 'subconscious_';
  constructor(
    private readonly onMismatch: (error: AgentContainerOwnershipError) => void = error => console.error(`[AgentContainerIsolation] ${ error.message }`),
    private readonly onUnverifiable: (message: string) => void = message => console.warn(`[AgentContainerIsolation] ${ message }`),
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
    // Unstamped legacy subconscious graphs only; any other child must carry the owner stamp.
    if (stateThreadId.startsWith(AgentContainerOwnershipGuard.SUBCONSCIOUS_THREAD_PREFIX) && this.text(meta.parentConversationId) === runtime.threadId) return;
    const error = new AgentContainerOwnershipError({ stateThreadId, runtimeThreadId: runtime.threadId, runtimeJobId: runtime.jobId, podId: runtime.podId });
    try { this.onMismatch(error) } catch { /* logging must never mask the refusal */ }
    throw error;
  }
  private text(value: unknown): string | undefined {
    return typeof value === 'string' && value ? value : undefined;
  }
}
export const agentContainerOwnershipGuard = new AgentContainerOwnershipGuard();

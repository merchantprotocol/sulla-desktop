// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MemoryWriterInboxService } from './MemoryWriterInboxService';
import { AmbientAgentScope } from '../../services/AmbientAgentScope';

export interface TurnFinishedMetadata {
  threadId?: unknown;
  workflowNodeId?: unknown;
  activeWorkflow?: unknown;
  scopedWorkflowId?: unknown;
  [key: string]: unknown;
}

export interface MemoryAgentDefinitionLookup {
  injectsObservations(agentId: string): Promise<boolean>;
}

/**
 * Turn-finished hook for the memory writer inbox. Fire-and-forget: it never
 * throws, never awaits on the chat path, and logs its own failures. Skips
 * workflow runs, subconscious threads, and agents whose definition sets
 * config.injectObservations === false. Never queues either writer's own
 * thread (memory-writer:* or goals-writer:*), so a writer can never wake itself.
 */
export class TurnFinishedMemoryNotifier {
  /** Thread ids of the eight singleton writers. Their own turns are never fed back to the inbox. */
  static readonly MEMORY_WRITER_THREAD_PREFIX = 'memory-writer:';
  static readonly GOALS_WRITER_THREAD_PREFIX = 'goals-writer:';

  static isMemoryWriterThread(threadId: string): boolean {
    return String(threadId || '').trim().startsWith(TurnFinishedMemoryNotifier.MEMORY_WRITER_THREAD_PREFIX);
  }

  static isGoalsWriterThread(threadId: string): boolean {
    return String(threadId || '').trim().startsWith(TurnFinishedMemoryNotifier.GOALS_WRITER_THREAD_PREFIX);
  }

  /** Summarizer, tool-result digester and other internal runs: not conversations, never queued. */
  static readonly SUBCONSCIOUS_THREAD_PREFIX = 'subconscious_';

  static isSubconsciousThread(threadId: string, metadata?: TurnFinishedMetadata | null): boolean {
    return String(threadId || '').trim().startsWith(TurnFinishedMemoryNotifier.SUBCONSCIOUS_THREAD_PREFIX) || metadata?.subconsciousSilent === true;
  }

  constructor(
    private readonly inbox: () => MemoryWriterInboxService,
    private readonly definitions: MemoryAgentDefinitionLookup,
    private readonly resolveAgentId: (metadata: TurnFinishedMetadata) => string,
    private readonly logger: { warn: (...args: unknown[]) => void; info: (...args: unknown[]) => void } = console,
    /** Whether the domain writers accept work; production always does, tests may inject false. */
    private readonly engineActive: () => Promise<boolean> = async() => true,
    /**
     * The writers are global, not owned by the finishing chat. The hand-off (and every inbox
     * wake timer it arms) leaves the turn's container runtime and provider transport scope.
     */
    private readonly handOff: <T>(action: () => T) => T = action => AmbientAgentScope.exit(action),
    private readonly notifyGoalsInbox?: (threadId: string) => Promise<void>,
  ) {}

  /** Schedule the notification and return immediately. */
  notifyTurnFinished(metadata: TurnFinishedMetadata | null | undefined): void {
    try {
      const threadId = typeof metadata?.threadId === 'string' ? metadata.threadId.trim() : '';
      if (!metadata || !threadId) return;
      if (metadata.workflowNodeId || metadata.activeWorkflow || metadata.scopedWorkflowId) return;
      if (TurnFinishedMemoryNotifier.isSubconsciousThread(threadId, metadata)) return;
      const agentId = this.resolveAgentId(metadata);
      void this.handOff(() => this.deliver(threadId, agentId)).catch(error => this.warn(threadId, error));
    } catch (error) {
      this.warn(typeof metadata?.threadId === 'string' ? metadata.threadId : null, error);
    }
  }

  /** The awaited body, exposed so callers that own a promise (tests, writers) can observe completion. */
  async deliver(threadId: string, agentId: string): Promise<boolean> {
    if (!(await this.engineActive())) return false;
    if (TurnFinishedMemoryNotifier.isMemoryWriterThread(threadId)) {
      this.logger.info(`[MemoryWriterInbox] ${ JSON.stringify({ event: 'notify_skipped', threadId, agentId, reason: 'memory_writer_thread' }) }`);
      return false;
    }
    if (TurnFinishedMemoryNotifier.isGoalsWriterThread(threadId)) {
      this.logger.info(`[MemoryWriterInbox] ${ JSON.stringify({ event: 'notify_skipped', threadId, agentId, reason: 'goals_writer_thread' }) }`);
      return false;
    }
    if (agentId && !(await this.definitions.injectsObservations(agentId))) {
      this.logger.info(`[MemoryWriterInbox] ${ JSON.stringify({ event: 'notify_skipped', threadId, agentId, reason: 'injectObservations_false' }) }`);
      return false;
    }
    await this.inbox().notify(threadId);
    if (this.notifyGoalsInbox) {
      try {
        await this.notifyGoalsInbox(threadId);
      } catch {
        this.logger.warn(`[GoalsWriterInbox] ${ JSON.stringify({ event: 'notify_failed', threadId }) }`);
      }
    }

    return true;
  }

  private warn(threadId: string | null, error: unknown): void {
    this.logger.warn('[MemoryWriterInbox] turn notify failed', { threadId, error: error instanceof Error ? error.message : String(error) });
  }
}

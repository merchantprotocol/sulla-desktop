// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { postgresClient } from '../../database/PostgresClient';
import { MemoryWriterInboxService } from '../../memory/writerInbox/MemoryWriterInboxService';
import { MemoryWriterInboxWakeHub } from '../../memory/writerInbox/MemoryWriterInboxWakeHub';
import { TurnFinishedMemoryNotifier } from '../../memory/writerInbox/TurnFinishedMemoryNotifier';
import type { MemoryAgentDefinitionLookup } from '../../memory/writerInbox/TurnFinishedMemoryNotifier';
import { DEFAULT_CORE_ROUTINE_AGENT_ID } from '../../routines/core/defaultCoreAgent';
import { resolveAgentIdentity } from '../../utils/agentIdentity';
import { MemoryWriterInboxRepository } from '../Repositories/MemoryWriterInboxRepository';

/** Mirrors BaseNode.shouldInjectObservationsForAgent: unknown/core agents inject; lookup failures default to inject. */
class AgentDefinitionObservationLookup implements MemoryAgentDefinitionLookup {
  async injectsObservations(agentId: string): Promise<boolean> {
    if (!agentId || agentId === DEFAULT_CORE_ROUTINE_AGENT_ID) return true;
    try {
      const { agentDefinitionService } = await import('../../services/AgentDefinitionService');
      const definition = await agentDefinitionService.findBySlug(agentId);

      return (definition as { config?: { injectObservations?: unknown } } | null)?.config?.injectObservations !== false;
    } catch {
      return true;
    }
  }
}

/** Lazily builds the one shared inbox service (and its turn notifier) per process. */
export class MemoryWriterInboxServiceProvider {
  private inboxService: MemoryWriterInboxService | null = null;
  private turnNotifier: TurnFinishedMemoryNotifier | null = null;

  service(): MemoryWriterInboxService {
    this.inboxService ??= new MemoryWriterInboxService(
      new MemoryWriterInboxRepository(postgresClient),
      new MemoryWriterInboxWakeHub(),
    );

    return this.inboxService;
  }

  notifier(): TurnFinishedMemoryNotifier {
    this.turnNotifier ??= new TurnFinishedMemoryNotifier(
      () => this.service(),
      new AgentDefinitionObservationLookup(),
      metadata => resolveAgentIdentity(metadata as Parameters<typeof resolveAgentIdentity>[0]),
    );

    return this.turnNotifier;
  }
}

export const memoryWriterInboxProvider = new MemoryWriterInboxServiceProvider();

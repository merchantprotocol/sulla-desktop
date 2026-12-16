// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import Logging from '@pkg/utils/logging';

import { postgresClient } from '../../database/PostgresClient';
import { MultiDomainObservationBookmarkRepository } from '../../database/repositories/MultiDomainObservationBookmarkRepository';
import { memoryEngineSetting } from '../../memory/MemoryEngineSetting';
import { MemoryWriterInboxService } from '../../memory/writerInbox/MemoryWriterInboxService';
import { MemoryWriterInboxWakeHub } from '../../memory/writerInbox/MemoryWriterInboxWakeHub';
import { TurnFinishedMemoryNotifier } from '../../memory/writerInbox/TurnFinishedMemoryNotifier';
import type { MemoryAgentDefinitionLookup } from '../../memory/writerInbox/TurnFinishedMemoryNotifier';
import { DEFAULT_CORE_ROUTINE_AGENT_ID } from '../../routines/core/defaultCoreAgent';
import { FULL_AGENT_TOOL_NAMES } from '../../tools/fullAgentTools';
import { resolveAgentIdentity } from '../../utils/agentIdentity';
import { DomainMemoryWriter } from '../../memory/writers/DomainMemoryWriter';
import { DomainPromptRegistry } from '../../memory/writers/DomainPromptRegistry';
import { DomainWriterMaterialFormatter } from '../../memory/writers/DomainWriterMaterialFormatter';
import { DomainWriterSession } from '../../memory/writers/DomainWriterSession';
import { DomainMemoryWriteLedger } from '../../memory/writers/DomainMemoryWriteLedger';
import {
  GraphRegistryDomainWriterRunner, MemoryEngineWriterGate, TeeWriterLogger, NodeWriterTimers, ProviderSessionStoreDropper, ThreadTokenUsageProbe,
} from '../../memory/writers/DomainWriterRuntimeAdapters';
import type { WriterLogger } from '../../memory/writers/DomainWriterContracts';
import { MemoryWriterRunner } from '../../memory/writers/MemoryWriterRunner';
import type { MemoryDomain } from '../../memory/writerInbox/MemoryDomainCatalog';
import { DomainWriterMaterialRepository } from '../Repositories/DomainWriterMaterialRepository';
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

/** Lazily builds the one shared inbox service, its turn notifier and the eight-writer runner per process. */
export class MemoryWriterInboxServiceProvider {
  private inboxService: MemoryWriterInboxService | null = null;
  private turnNotifier: TurnFinishedMemoryNotifier | null = null;
  private writerRunner: MemoryWriterRunner | null = null;
  private fileLogger: WriterLogger | null = null;
  private readonly ledger = new DomainMemoryWriteLedger();

  /**
   * Writer, inbox and notifier events go to memoryWriter.log in the app log
   * folder (and the console). Before, they went to the console only and never
   * reached a log file, so failed or empty reviews left no trace.
   */
  logger(): WriterLogger {
    this.fileLogger ??= new TeeWriterLogger(Logging.memoryWriter, console);

    return this.fileLogger;
  }

  /** Domain-memory write attempts reported by the tools; each writer reads its own run's outcomes. */
  writeLedger(): DomainMemoryWriteLedger {
    return this.ledger;
  }

  service(): MemoryWriterInboxService {
    this.inboxService ??= new MemoryWriterInboxService(
      new MemoryWriterInboxRepository(postgresClient),
      new MemoryWriterInboxWakeHub(),
      {},
      this.logger(),
    );

    return this.inboxService;
  }

  notifier(): TurnFinishedMemoryNotifier {
    this.turnNotifier ??= new TurnFinishedMemoryNotifier(
      () => this.service(),
      new AgentDefinitionObservationLookup(),
      metadata => resolveAgentIdentity(metadata as Parameters<typeof resolveAgentIdentity>[0]),
      this.logger(),
      async() => (await memoryEngineSetting.resolve()).multiDomainActive,
    );

    return this.turnNotifier;
  }

  /** The one runner of the eight singleton domain writers. Built once; shared by every agent and conversation. */
  runner(): MemoryWriterRunner {
    if (this.writerRunner) return this.writerRunner;
    const inbox = this.service();
    const prompts = new DomainPromptRegistry();
    const material = new DomainWriterMaterialRepository(postgresClient);
    const bookmarks = new MultiDomainObservationBookmarkRepository(postgresClient);
    const graph = new GraphRegistryDomainWriterRunner();
    const usage = new ThreadTokenUsageProbe();
    const sessions = new ProviderSessionStoreDropper();
    const formatter = new DomainWriterMaterialFormatter();
    const timers = new NodeWriterTimers();
    const logger = this.logger();
    const gate = new MemoryEngineWriterGate();
    this.writerRunner = new MemoryWriterRunner(inbox, (domain: MemoryDomain, bootEpoch: number) => new DomainMemoryWriter(
      domain,
      new DomainWriterSession(domain, bootEpoch, usage, sessions, {}, Date.now, logger),
      prompts.promptFor(domain),
      FULL_AGENT_TOOL_NAMES,
      inbox, material, bookmarks, graph, formatter, timers,
      {}, logger, Date.now, gate, this.ledger,
    ), logger);

    return this.writerRunner;
  }

  /** App start: start the eight writers once. Never per conversation. Skipped when memoryEngine is 'v7'. */
  async startWriters(): Promise<void> {
    if (!(await memoryEngineSetting.resolve()).multiDomainActive) {
      this.logger().info('[MemoryWriterInbox] memoryEngine is v7: the eight domain writers stay stopped');
      return;
    }
    await this.runner().start();
  }

  /** App shutdown: stop the writers and the inbox sweep. */
  stopWriters(): void {
    this.writerRunner?.stop();
  }
}

export const memoryWriterInboxProvider = new MemoryWriterInboxServiceProvider();

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient } from '../../database/PostgresClient';
import { MultiDomainObservationBookmarkRepository } from '../../database/repositories/MultiDomainObservationBookmarkRepository';
import { memoryEngineSetting } from '../../memory/MemoryEngineSetting';
import { MemoryWriterInboxService } from '../../memory/writerInbox/MemoryWriterInboxService';
import { MemoryWriterInboxWakeHub } from '../../memory/writerInbox/MemoryWriterInboxWakeHub';
import { TurnFinishedMemoryNotifier } from '../../memory/writerInbox/TurnFinishedMemoryNotifier';
import type { MemoryAgentDefinitionLookup } from '../../memory/writerInbox/TurnFinishedMemoryNotifier';
import { DEFAULT_CORE_ROUTINE_AGENT_ID } from '../../routines/core/defaultCoreAgent';
import { resolveAgentIdentity } from '../../utils/agentIdentity';
import { BackgroundWriterLogger } from '../../memory/writers/BackgroundWriterLogger';
import { DomainMemoryWriter } from '../../memory/writers/DomainMemoryWriter';
import {
  CompositeWriterEnabledGate,
  DomainMemoryWriterDefinitionConfig,
  type DomainMemoryWriterDefinitionConfigPort,
} from '../../memory/writers/DomainMemoryWriterDefinitionConfig';
import {
  DefinitionDomainPromptSource,
  DomainPromptRegistry,
} from '../../memory/writers/DomainPromptRegistry';
import { DomainWriterMaterialFormatter } from '../../memory/writers/DomainWriterMaterialFormatter';
import { DomainWriterSession } from '../../memory/writers/DomainWriterSession';
import { DomainMemoryWriteLedger } from '../../memory/writers/DomainMemoryWriteLedger';
import {
  DefinitionDomainToolSource,
  GraphRegistryDomainWriterRunner,
  MemoryEngineWriterGate,
  NodeWriterTimers,
  ProviderSessionStoreDropper,
  ThreadTokenUsageProbe,
} from '../../memory/writers/DomainWriterRuntimeAdapters';
import {
  DefaultSubconsciousCandidateResolver,
  DomainWriterRuntimePolicy,
} from '../../memory/writers/DomainWriterRuntimePolicy';
import { SharedDomainWriterContainerManager } from '../../memory/writers/SharedDomainWriterContainerManager';
import type {
  DomainWriterRuntimePolicyPort,
  WriterEnabledGate,
  WriterLogger,
  WriterTimerPort,
} from '../../memory/writers/DomainWriterContracts';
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

export interface MemoryWriterInboxServiceProviderDeps {
  readonly logger?:                   WriterLogger;
  readonly timers?:                   WriterTimerPort;
  readonly definitionConfig?:         DomainMemoryWriterDefinitionConfigPort;
  readonly memoryEngineGate?:         WriterEnabledGate;
  readonly runtimePolicy?:            DomainWriterRuntimePolicyPort;
  readonly containerManager?:         SharedDomainWriterContainerManager;
  readonly subscribeAgentChanges?:    (listener: () => void) => Promise<() => void>;
  readonly now?:                      () => number;
}

/** Lazily builds the one shared inbox service, turn notifier, container manager, and eight-writer runner per process. */
export class MemoryWriterInboxServiceProvider {
  static readonly DEFAULT_STOP_TIMEOUT_MS = 10_000;

  private readonly writerLogger: WriterLogger;
  private readonly timers: WriterTimerPort;
  private readonly now: () => number;
  private readonly subscribeAgentChanges: (listener: () => void) => Promise<() => void>;

  private inboxService: MemoryWriterInboxService | null = null;
  private turnNotifier: TurnFinishedMemoryNotifier | null = null;
  private writerRunner: MemoryWriterRunner | null = null;
  private writerDefinitionConfig: DomainMemoryWriterDefinitionConfigPort | null = null;
  private writerEngineGate: WriterEnabledGate | null = null;
  private writerRuntimePolicy: DomainWriterRuntimePolicyPort | null = null;
  private sharedContainerManager: SharedDomainWriterContainerManager | null = null;
  private unsubscribeAgentChanges: (() => void) | null = null;
  private lastDefinitionEnabled: boolean | null = null;
  private definitionSyncChain: Promise<void> = Promise.resolve();
  private readonly ledger = new DomainMemoryWriteLedger();

  constructor(deps: MemoryWriterInboxServiceProviderDeps = {}) {
    this.writerLogger = deps.logger ?? new BackgroundWriterLogger();
    this.timers = deps.timers ?? new NodeWriterTimers();
    this.now = deps.now ?? Date.now;
    this.writerDefinitionConfig = deps.definitionConfig ?? null;
    this.writerEngineGate = deps.memoryEngineGate ?? null;
    this.writerRuntimePolicy = deps.runtimePolicy ?? null;
    this.sharedContainerManager = deps.containerManager ?? null;
    this.subscribeAgentChanges = deps.subscribeAgentChanges ?? (async listener => {
      const { agentDefinitionService } = await import('../../services/AgentDefinitionService');
      return agentDefinitionService.onRoutableAgentsChanged(listener);
    });
  }

  /**
   * Shared lazy Desktop `background.log` logger injected across every writer,
   * inbox, notifier, definition config, gate, policy, and container manager.
   */
  logger(): WriterLogger {
    return this.writerLogger;
  }

  /** Domain-memory write attempts reported by the tools; each writer reads its own run's outcomes. */
  writeLedger(): DomainMemoryWriteLedger {
    return this.ledger;
  }

  /** Shared definition config loader for `domain-memory-writer`. */
  definitionConfig(): DomainMemoryWriterDefinitionConfigPort {
    this.writerDefinitionConfig ??= new DomainMemoryWriterDefinitionConfig(undefined, this.logger());
    return this.writerDefinitionConfig;
  }

  /** Shared capability-driven runtime policy inspecting ALL Subconscious-role candidates. */
  runtimePolicy(): DomainWriterRuntimePolicyPort {
    this.writerRuntimePolicy ??= new DomainWriterRuntimePolicy(
      new DefaultSubconsciousCandidateResolver({ logger: this.logger() }),
    );
    return this.writerRuntimePolicy;
  }

  /** Single shared non-root container manager for all eight singleton domain writers. */
  containerManager(): SharedDomainWriterContainerManager {
    this.sharedContainerManager ??= new SharedDomainWriterContainerManager({
      definitionConfig: this.definitionConfig(),
      timers:           this.timers,
      logger:           this.logger(),
    });
    return this.sharedContainerManager;
  }

  /** Fail-closed composite gate requiring BOTH multi-domain engine AND enabled `domain-memory-writer`. */
  enabledGate(): WriterEnabledGate {
    this.writerEngineGate ??= new MemoryEngineWriterGate();
    return new CompositeWriterEnabledGate([this.writerEngineGate, this.definitionConfig()], this.logger());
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
    const logger = this.logger();
    const inbox = this.service();
    const definitionConfig = this.definitionConfig();
    const prompts = new DomainPromptRegistry();
    const promptSource = new DefinitionDomainPromptSource(prompts, definitionConfig);
    const toolSource = new DefinitionDomainToolSource(definitionConfig);
    const material = new DomainWriterMaterialRepository(postgresClient);
    const bookmarks = new MultiDomainObservationBookmarkRepository(postgresClient);
    const graph = new GraphRegistryDomainWriterRunner({
      runtimePolicy:    this.runtimePolicy(),
      containerManager: this.containerManager(),
      timers:           this.timers,
    });
    const usage = new ThreadTokenUsageProbe();
    const sessions = new ProviderSessionStoreDropper({ logger });
    const formatter = new DomainWriterMaterialFormatter();
    const gate = this.enabledGate();

    this.writerRunner = new MemoryWriterRunner(
      inbox,
      (domain: MemoryDomain, bootEpoch: number) => new DomainMemoryWriter(
        domain,
        new DomainWriterSession(domain, bootEpoch, usage, sessions, {}, this.now, logger),
        promptSource,
        toolSource,
        inbox,
        material,
        bookmarks,
        graph,
        formatter,
        this.timers,
        {},
        logger,
        this.now,
        gate,
        this.ledger,
      ),
      logger,
      this.now,
      this.timers,
    );

    return this.writerRunner;
  }

  /** App start: start the eight writers once and subscribe to definition change hints. Skipped when memoryEngine is 'v7'. */
  async startWriters(): Promise<void> {
    if (!(await memoryEngineSetting.resolve()).multiDomainActive) {
      this.logger().info(`[MemoryWriter] ${ JSON.stringify({
        event:  'writers_start_skipped',
        reason: 'memory_engine_v7',
      }) }`);
      return;
    }

    this.lastDefinitionEnabled = await this.definitionConfig().isEnabled();
    await this.ensureAgentChangeSubscription();
    await this.runner().start();
  }

  /**
   * App shutdown: stop all writers and close the shared non-root container
   * under a bounded deadline so Desktop exit never hangs.
   */
  async stopWriters(timeoutMs = MemoryWriterInboxServiceProvider.DEFAULT_STOP_TIMEOUT_MS): Promise<void> {
    this.unsubscribeAgentChanges?.();
    this.unsubscribeAgentChanges = null;
    this.lastDefinitionEnabled = null;

    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : MemoryWriterInboxServiceProvider.DEFAULT_STOP_TIMEOUT_MS;
    const startedAt = this.now();
    const containerManager = this.sharedContainerManager;

    if (this.writerRunner) {
      const runnerTimeoutMs = containerManager
        ? Math.max(1, Math.floor(effectiveTimeoutMs / 2))
        : effectiveTimeoutMs;
      await this.writerRunner.stop(runnerTimeoutMs);
    }

    if (containerManager) {
      const elapsedMs = Math.max(0, this.now() - startedAt);
      const remainingMs = Math.max(1, effectiveTimeoutMs - elapsedMs);
      let timedOut = false;
      let timerHandle: unknown = null;
      try {
        await Promise.race([
          containerManager.close('shutdown'),
          new Promise<void>(resolve => {
            timerHandle = this.timers.set(() => {
              timedOut = true;
              resolve();
            }, remainingMs);
          }),
        ]);
      } finally {
        if (timerHandle !== null) this.timers.clear(timerHandle);
      }
      if (timedOut) {
        this.logger().warn(`[MemoryWriter] ${ JSON.stringify({
          event:     'shared_writer_container_shutdown_timed_out',
          timeoutMs: remainingMs,
        }) }`);
      }
    }
  }

  private async ensureAgentChangeSubscription(): Promise<void> {
    if (this.unsubscribeAgentChanges) return;
    try {
      this.unsubscribeAgentChanges = await this.subscribeAgentChanges(() => {
        void this.handleRoutableAgentsChanged();
      });
    } catch (error) {
      this.logger().warn(`[MemoryWriter] ${ JSON.stringify({
        event: 'writer_agent_change_subscription_failed',
        error: error instanceof Error ? error.message : String(error),
      }) }`);
    }
  }

  /**
   * Hint listener for `agentDefinitionService.onRoutableAgentsChanged()`:
   * re-reads `domain-memory-writer` enablement and diffs against the last
   * observed state. Per-batch `CompositeWriterEnabledGate` remains source of truth.
   */
  private handleRoutableAgentsChanged(): Promise<void> {
    const next = this.definitionSyncChain
      .then(() => this.syncDefinitionEnabledState())
      .catch(error => {
        this.logger().warn(`[MemoryWriter] ${ JSON.stringify({
          event: 'writer_definition_change_sync_failed',
          error: error instanceof Error ? error.message : String(error),
        }) }`);
      });
    this.definitionSyncChain = next;
    return next;
  }

  private async syncDefinitionEnabledState(): Promise<void> {
    const currentEnabled = await this.definitionConfig().isEnabled();
    const previousEnabled = this.lastDefinitionEnabled;
    this.lastDefinitionEnabled = currentEnabled;

    if (previousEnabled === currentEnabled) return;

    if (previousEnabled === true && currentEnabled === false) {
      this.logger().info(`[MemoryWriter] ${ JSON.stringify({
        event: 'writer_definition_disabled_hint',
      }) }`);
      this.writerRunner?.abortActiveTurns();
      await this.sharedContainerManager?.close('writer-disabled');
      return;
    }

    if (previousEnabled === false && currentEnabled === true) {
      this.logger().info(`[MemoryWriter] ${ JSON.stringify({
        event: 'writer_definition_enabled_hint',
      }) }`);
      this.writerRunner?.wakeAll();
    }
  }
}

export const memoryWriterInboxProvider = new MemoryWriterInboxServiceProvider();

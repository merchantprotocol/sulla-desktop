// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { InfrastructureFailure } from '../../languagemodels/providerRecovery';
import {
  DomainMemoryToolCatalog,
  type DomainMemoryToolName,
} from '../../tools/domainmemory/DomainMemoryToolCatalog';
import type { BaseThreadState, Graph } from '../../nodes/Graph';
import type { DomainMemoryWriterDefinitionConfigPort } from './DomainMemoryWriterDefinitionConfig';
import type { DomainWriterRunPacer } from './DomainWriterRunPacer';
import type {
  DomainWriterGraphRunner,
  DomainWriterRunRequest,
  DomainWriterRunResult,
  DomainWriterRuntimePolicyPort,
  DomainWriterToolSource,
  WriterContainerTurnRunner,
  WriterContextUsageProbe,
  WriterEnabledGate,
  WriterLogger,
  WriterProviderSessionDropper,
  WriterTimerPort,
} from './DomainWriterContracts';

/*
 * Runtime adapters for the domain writers. Heavy runtime dependencies are
 * imported lazily so `nodes/Graph.ts -> MemoryWriterInboxServiceProvider ->
 * writers/` never creates a static import cycle.
 */

export interface DomainWriterGraphCreateOptions {
  readonly domain:       string;
  readonly threadId:     string;
  readonly systemPrompt: string;
  readonly userMessage:  string;
  readonly allowedTools: readonly string[];
  readonly abort?:       AbortController;
}

export type DomainWriterGraphCreator = (
  opts: DomainWriterGraphCreateOptions,
) => Promise<{ graph: Graph<BaseThreadState>; state: BaseThreadState; threadId: string }>;

export interface GraphRegistryDomainWriterRunnerOptions {
  readonly maxIterations?:    number;
  readonly runTimeoutMs?:     number;
  readonly timers?:           WriterTimerPort;
  readonly runtimePolicy?:    DomainWriterRuntimePolicyPort;
  readonly containerManager?: WriterContainerTurnRunner;
  readonly createWriter?:     DomainWriterGraphCreator;
  readonly exitAmbientScope?: <T>(action: () => T) => T;
  /** Optional shared concurrency + start-spacing pacer across the eight singleton writers. */
  readonly pacer?:            DomainWriterRunPacer;
}

/**
 * Runs one writer turn on the subconscious graph with the writer's stable
 * thread id, routing execution strictly through `DomainWriterRuntimePolicy`
 * and `SharedDomainWriterContainerManager`:
 *
 * - `'api'` -> runs directly inside `AmbientAgentScope.exit()` (zero containers).
 * - `'container-cli'` -> runs inside `containerManager.runInContainer(...)`
 *   using the resolved triggering provider and required binaries.
 * - `'unsupported-cli'` -> throws `InfrastructureFailure` (fail-closed, zero
 *   VM root execution).
 *
 * Passing the constructed `state` into `runtimePolicy.decide(state)` memoizes
 * the Subconscious-role candidate resolution via `TurnProviderResolver` so the
 * subsequent `graph.execute(state, ...)` reuses the exact same resolution.
 *
 * Every run has a hard deadline (well below the inbox lease) and follows the
 * writer's stop signal so a hung provider call can never hold the writer forever.
 */
export class GraphRegistryDomainWriterRunner implements DomainWriterGraphRunner {
  static readonly DEFAULT_RUN_TIMEOUT_MS = 8 * 60_000;

  private readonly maxIterations: number;
  private readonly runTimeoutMs: number;
  private readonly timers: WriterTimerPort;
  private runtimePolicy?: DomainWriterRuntimePolicyPort;
  private containerManager?: WriterContainerTurnRunner;
  private readonly createWriter?: DomainWriterGraphCreator;
  private readonly exitAmbientScope?: <T>(action: () => T) => T;
  private readonly pacer?: DomainWriterRunPacer;

  constructor(
    optionsOrMaxIterations: GraphRegistryDomainWriterRunnerOptions | number = {},
    runTimeoutMs = GraphRegistryDomainWriterRunner.DEFAULT_RUN_TIMEOUT_MS,
    timers: WriterTimerPort = new NodeWriterTimers(),
  ) {
    if (typeof optionsOrMaxIterations === 'number') {
      this.maxIterations = optionsOrMaxIterations;
      this.runTimeoutMs = runTimeoutMs;
      this.timers = timers;
    } else {
      this.maxIterations = optionsOrMaxIterations.maxIterations ?? 12;
      this.runTimeoutMs = optionsOrMaxIterations.runTimeoutMs ?? GraphRegistryDomainWriterRunner.DEFAULT_RUN_TIMEOUT_MS;
      this.timers = optionsOrMaxIterations.timers ?? new NodeWriterTimers();
      this.runtimePolicy = optionsOrMaxIterations.runtimePolicy;
      this.containerManager = optionsOrMaxIterations.containerManager;
      this.createWriter = optionsOrMaxIterations.createWriter;
      this.exitAmbientScope = optionsOrMaxIterations.exitAmbientScope;
      this.pacer = optionsOrMaxIterations.pacer;
    }
  }

  /** Writers are global: a run never inherits a chat's container runtime or provider transport. */
  async run(request: DomainWriterRunRequest): Promise<DomainWriterRunResult> {
    if (this.exitAmbientScope) {
      return this.exitAmbientScope(() => this.runOutsideAnyTurn(request));
    }
    const { AmbientAgentScope } = await import('../../services/AmbientAgentScope');

    return AmbientAgentScope.exit(() => this.runOutsideAnyTurn(request));
  }

  private async runOutsideAnyTurn(request: DomainWriterRunRequest): Promise<DomainWriterRunResult> {
    if (request.signal?.aborted) throw new Error(`memory writer run for ${ request.domain } was stopped`);
    const abort = new AbortController();
    let reason = `memory writer run for ${ request.domain } was stopped`;
    const aborted = new Promise<never>((_resolve, reject) => {
      abort.signal.addEventListener('abort', () => reject(new Error(reason)), { once: true });
    });
    aborted.catch(() => undefined);
    const onStop = () => abort.abort();
    request.signal?.addEventListener('abort', onStop, { once: true });
    const timer = this.timers.set(() => {
      reason = `memory writer run for ${ request.domain } timed out after ${ this.runTimeoutMs }ms`;
      abort.abort();
    }, this.runTimeoutMs);

    try {
      const execute = async(): Promise<DomainWriterRunResult> => {
        const allowedTools = DomainMemoryToolCatalog.intersectAllowed(request.tools);
        const { graph, state } = await Promise.race([
          this.createWriterGraph({
            domain:       request.domain,
            threadId:     request.threadId,
            systemPrompt: request.systemPrompt,
            userMessage:  request.userMessage,
            allowedTools,
            abort,
          }),
          aborted,
        ]);

        // Resolve Subconscious candidates against `state` so TurnProviderResolver
        // memoizes the exact candidate resolution reused by graph.execute().
        const policy = await this.resolveRuntimePolicy();
        const decision = await Promise.race([policy.decide(state), aborted]);
        if (abort.signal.aborted) throw new Error(reason);

        let finished: BaseThreadState | undefined;
        if (decision.mode === 'unsupported-cli') {
          throw new InfrastructureFailure(decision.reason);
        } else if (decision.mode === 'api') {
          finished = await Promise.race([
            graph.execute(state, 'subconscious', { maxIterations: this.maxIterations }),
            aborted,
          ]);
        } else {
          const containerManager = await this.resolveContainerManager();
          finished = await Promise.race([
            containerManager.runInContainer(
              {
                threadId:         request.threadId,
                provider:         decision.triggeringProvider,
                requiredBinaries: decision.requiredBinaries,
                signal:           abort.signal,
              },
              () => graph.execute(state, 'subconscious', { maxIterations: this.maxIterations }),
            ),
            aborted,
          ]);
        }

        // A run that resolved after its abort is not trusted as reviewed.
        if (abort.signal.aborted) throw new Error(reason);
        const metadata = (finished?.metadata ?? state.metadata) as Record<string, unknown>;
        const messages = (finished?.messages ?? state.messages) as Array<{ role?: string; content?: unknown }>;

        return {
          completed:         messages.some(message => message?.role === 'assistant' && typeof message.content === 'string' && message.content.trim() !== ''),
          providerCompacted: typeof metadata.cliCompactedAt === 'number',
        };
      };

      // Bound any pacer queue wait inside the same runTimeoutMs deadline so
      // queued domains can never hold an inbox batch lease past its timeout.
      return this.pacer
        ? await this.pacer.run(abort.signal, execute, () => reason)
        : await execute();
    } finally {
      this.timers.clear(timer);
      request.signal?.removeEventListener('abort', onStop);
    }
  }

  private async createWriterGraph(opts: DomainWriterGraphCreateOptions): Promise<{
    graph:    Graph<BaseThreadState>;
    state:    BaseThreadState;
    threadId: string;
  }> {
    if (this.createWriter) return this.createWriter(opts);
    const { GraphRegistry } = await import('../../services/GraphRegistry');

    return GraphRegistry.createDomainMemoryWriter(opts);
  }

  private async resolveRuntimePolicy(): Promise<DomainWriterRuntimePolicyPort> {
    if (!this.runtimePolicy) {
      const { DomainWriterRuntimePolicy } = await import('./DomainWriterRuntimePolicy');
      this.runtimePolicy = new DomainWriterRuntimePolicy();
    }
    return this.runtimePolicy;
  }

  private async resolveContainerManager(): Promise<WriterContainerTurnRunner> {
    if (!this.containerManager) {
      const { SharedDomainWriterContainerManager } = await import('./SharedDomainWriterContainerManager');
      this.containerManager = new SharedDomainWriterContainerManager({ timers: this.timers });
    }
    return this.containerManager;
  }
}

/**
 * Resolves the single authoritative allowed domain-memory tool list from the
 * shared `domain-memory-writer` definition, strictly intersected with
 * `DomainMemoryToolCatalog.NAMES` (never `exec`).
 */
export class DefinitionDomainToolSource implements DomainWriterToolSource {
  constructor(private readonly definitionConfig: DomainMemoryWriterDefinitionConfigPort) {}

  async allowedTools(): Promise<readonly DomainMemoryToolName[]> {
    const config = await this.definitionConfig.resolveConfig();
    return DomainMemoryToolCatalog.intersectAllowed(config.allowedTools);
  }
}

/** The production gate: the eight domain writers are the only memory writers, so they always drain. */
export class AlwaysEnabledWriterGate implements WriterEnabledGate {
  async isEnabled(): Promise<boolean> {
    return true;
  }
}

interface UsageSnapshot { turns: number; inputTokens: number }

/**
 * Latest prompt size of a writer thread from the per-turn provider usage
 * samples (AgentThreadTokenUsageService). Each provider turn on a resumed
 * session re-sends the whole context, so the prompt tokens of the turns since
 * the previous reading, divided by their count, estimate the current context.
 * Over-reporting only resets earlier; it never compacts.
 */
export class ThreadTokenUsageProbe implements WriterContextUsageProbe {
  private readonly previous = new Map<string, UsageSnapshot>();

  constructor(private readonly readSummary?: (threadId: string) => Promise<UsageSnapshot>) {}

  async lastPromptTokens(threadId: string): Promise<number | null> {
    const current = await this.summary(threadId);
    const before = this.previous.get(threadId) ?? { turns: 0, inputTokens: 0 };
    this.previous.set(threadId, current);
    const turns = current.turns - before.turns;
    if (turns <= 0) return null;

    return Math.max(0, Math.round((current.inputTokens - before.inputTokens) / turns));
  }

  private async summary(threadId: string): Promise<UsageSnapshot> {
    if (this.readSummary) return this.readSummary(threadId);
    const { getAgentThreadTokenUsageSummary } = await import('../../usage/providerUsage');
    const summary = await getAgentThreadTokenUsageSummary(threadId);

    return { turns: summary.turns, inputTokens: summary.inputTokens };
  }
}

export interface ProviderSessionStoreDropperDeps {
  readonly deleteProviderSession?:       (threadId: string) => Promise<void>;
  readonly releaseContainerMcpSessions?: (threadId: string) => Promise<void>;
  readonly logger?:                      WriterLogger;
}

/**
 * Provider-neutral cleanup for a retired domain writer thread: deletes its
 * durable provider session entries from `providerSessionStore` and releases any
 * cached per-container MCP sessions held by `MCPServerHost` for that thread.
 */
export class ProviderSessionStoreDropper implements WriterProviderSessionDropper {
  private readonly deleteProviderSession: (threadId: string) => Promise<void>;
  private readonly releaseContainerMcpSessions: (threadId: string) => Promise<void>;
  private readonly logger: WriterLogger;

  constructor(deps: ProviderSessionStoreDropperDeps = {}) {
    this.logger = deps.logger ?? ProviderSessionStoreDropper.defaultLogger();
    this.deleteProviderSession = deps.deleteProviderSession ?? (async threadId => {
      const { providerSessionStore } = await import('../../languagemodels/providerSessionStore');
      await providerSessionStore.deleteForThread(threadId);
    });
    this.releaseContainerMcpSessions = deps.releaseContainerMcpSessions ?? (async threadId => {
      await ProviderSessionStoreDropper.releaseSharedContainerMcpSessions(threadId, this.logger);
    });
  }

  async drop(threadId: string): Promise<void> {
    const normalized = String(threadId ?? '').trim();
    if (!normalized) return;
    await this.deleteProviderSession(normalized);
    await this.releaseContainerMcpSessions(normalized);
  }

  private static async releaseSharedContainerMcpSessions(threadId: string, logger: WriterLogger): Promise<void> {
    const [{ agentContainerRuntimeRegistry }, { getMCPServerHost }, { DomainWriterIdentity }] = await Promise.all([
      import('../../services/AgentContainerRuntimeRegistry'),
      import('@pkg/main/MCPServerHost'),
      import('../../../shared/DomainWriterIdentity'),
    ]);

    const mcpHost = getMCPServerHost() as unknown as {
      releaseContainerSession?: (leases: unknown, threadId: string) => void | Promise<void>;
    };
    if (typeof mcpHost?.releaseContainerSession !== 'function') return;

    const snapshot = agentContainerRuntimeRegistry.snapshot();
    const writerBindings = snapshot.bindings.filter(binding =>
      binding.jobId === DomainWriterIdentity.JOB_ID && binding.threadId === DomainWriterIdentity.OWNER_THREAD_ID,
    );

    for (const binding of writerBindings) {
      try {
        const leases = agentContainerRuntimeRegistry.sessionLeases(binding);
        if (leases) await mcpHost.releaseContainerSession(leases, threadId);
      } catch (error) {
        logger.warn(`[MemoryWriter] ${ JSON.stringify({
          event: 'writer_mcp_session_release_failed',
          threadId,
          error: error instanceof Error ? error.message : String(error),
        }) }`);
      }
    }
  }

  private static defaultLogger(): WriterLogger {
    return {
      info: (...args: unknown[]) => console.info(...args),
      warn: (...args: unknown[]) => console.warn(...args),
    };
  }
}

/** Node timers, unref'd so a retry timer never keeps the process alive. */
export class NodeWriterTimers implements WriterTimerPort {
  set(callback: () => void, delayMs: number): unknown {
    const handle = setTimeout(callback, delayMs);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  }

  clear(handle: unknown): void {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
}

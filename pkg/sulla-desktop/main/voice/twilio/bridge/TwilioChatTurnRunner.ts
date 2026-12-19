// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import { AbortService } from '../../../../agent/services/AbortService';
import { SpokenTextSanitizer } from '../audio/SpokenTextSanitizer';
import type { TwilioVoiceLogger } from '../TwilioVoiceTypes';

const DEFAULT_AGENT_ID = 'conversationalist';
const DEFAULT_ACTIVE_RUN_WAIT_TIMEOUT_MS = 30_000;
const DEFAULT_ACTIVE_RUN_POLL_INTERVAL_MS = 50;
const OVERHEARD_TAG_RE = /<overheard\b[^>]*>([\s\S]*?)<\/overheard>/gi;
const TWILIO_VOICE_CHANNEL_PREFIX = 'twilio-voice:';

export interface TwilioChatMessage {
  id?: string;
  role: string;
  content: unknown;
  timestamp?: number;
  metadata?: Record<string, unknown>;
}

export interface TwilioChatAbortHandle {
  readonly signal?: AbortSignal;
  abort(): void;
}

export interface TwilioChatGraphState {
  messages: TwilioChatMessage[];
  metadata: Record<string, unknown> & {
    threadId: string;
    wsChannel: string;
    agentId?: string;
    inputSource?: string;
    voiceMode?: unknown;
    desktopChatVisible?: boolean;
    voiceTurnId?: string;
    waitingForUser?: boolean;
    cycleComplete?: boolean;
    consecutiveSameNode?: number;
    iterations?: number;
    finalSummary?: string;
    agent?: {
      response?: string;
      status_report?: string;
    };
    options?: {
      abort?: TwilioChatAbortHandle;
      [key: string]: unknown;
    };
  };
}

export interface TwilioChatGraphHandle {
  graph: {
    execute(state: TwilioChatGraphState, startNode: string): Promise<unknown>;
  };
  state: TwilioChatGraphState;
}

export interface TwilioChatGraphProvider {
  getExisting(threadId: string): TwilioChatGraphHandle | null;
  getOrCreate(agentId: string, threadId: string): Promise<TwilioChatGraphHandle>;
}

export interface TwilioChatOwnerExecutor {
  runAsOwner<T>(
    state: TwilioChatGraphState,
    realAgentId: string,
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
}

export interface TwilioChatActiveRunGuard {
  isBusy(threadId: string, agentId: string): Promise<boolean> | boolean;
}

export interface TwilioChatBusMessage {
  type?: string;
  data?: Record<string, unknown>;
  channel?: string;
}

export interface TwilioChatMessageBus {
  onMessage(
    channelId: string,
    handler: (message: TwilioChatBusMessage) => void,
  ): (() => void) | null;
  disconnect?(channelId: string): void;
}

export interface TwilioChatAbortFactory {
  create(): TwilioChatAbortHandle;
}

export interface TwilioChatTimer {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export interface TwilioChatTurnInput {
  threadId: string;
  transcript: string;
  callSid: string;
  defaultAgentId?: string;
  signal?: AbortSignal;
  onSentence?: (sentence: string) => void;
}

export interface TwilioChatTurnResult {
  finalSpokenText: string;
  emittedSentenceCount: number;
  agentId: string;
  aborted: boolean;
}

export interface TwilioChatTurnRunnerOptions {
  graphProvider?: TwilioChatGraphProvider;
  ownerExecutor?: TwilioChatOwnerExecutor;
  activeRunGuard?: TwilioChatActiveRunGuard;
  messageBus?: TwilioChatMessageBus;
  abortFactory?: TwilioChatAbortFactory;
  sanitizer?: SpokenTextSanitizer;
  defaultAgentId?: string;
  activeRunWaitTimeoutMs?: number;
  activeRunPollIntervalMs?: number;
  timer?: TwilioChatTimer;
  now?: () => number;
  createTurnId?: () => string;
  logger?: TwilioVoiceLogger;
}

type MutatedMetadataKey = 'wsChannel' | 'inputSource' | 'voiceMode' | 'desktopChatVisible' | 'voiceTurnId';

interface MetadataSnapshot {
  entries: ReadonlyArray<{ key: MutatedMetadataKey; present: boolean; value: unknown }>;
  hadOptions: boolean;
  hadAbort: boolean;
  prevAbort: TwilioChatAbortHandle | undefined;
}

/**
 * Default Desktop GraphRegistry adapter loaded lazily so Linux unit tests
 * stay hermetic via constructor DI.
 */
class DesktopTwilioChatGraphProvider implements TwilioChatGraphProvider {
  private registryPromise: Promise<typeof import('../../../../agent/services/GraphRegistry')['GraphRegistry']> | null = null;
  private cachedRegistry: typeof import('../../../../agent/services/GraphRegistry')['GraphRegistry'] | null = null;

  getExisting(threadId: string): TwilioChatGraphHandle | null {
    if (!this.cachedRegistry) {
      return null;
    }
    const existing = this.cachedRegistry.get(threadId);
    if (!existing) {
      return null;
    }
    return existing as unknown as TwilioChatGraphHandle;
  }

  async resolveExistingAsync(threadId: string): Promise<TwilioChatGraphHandle | null> {
    const registry = await this.loadRegistry();
    const existing = registry.get(threadId);
    if (!existing) {
      return null;
    }
    return existing as unknown as TwilioChatGraphHandle;
  }

  async getOrCreate(agentId: string, threadId: string): Promise<TwilioChatGraphHandle> {
    const registry = await this.loadRegistry();
    const created = await registry.getOrCreateAgentGraph(agentId, threadId, {
      userVisibleBrowser: false,
      isTrustedUser: 'untrusted',
    });
    return created as unknown as TwilioChatGraphHandle;
  }

  private async loadRegistry(): Promise<typeof import('../../../../agent/services/GraphRegistry')['GraphRegistry']> {
    if (this.cachedRegistry) {
      return this.cachedRegistry;
    }
    if (!this.registryPromise) {
      this.registryPromise = import('../../../../agent/services/GraphRegistry').then((mod) => {
        this.cachedRegistry = mod.GraphRegistry;
        return mod.GraphRegistry;
      });
    }
    return this.registryPromise;
  }
}

/**
 * Default Desktop owner executor delegating to ApiChatRunFactory and
 * BackendGraphWebSocketService.executeOwnerApiGraph using the thread's real
 * agentId (never a synthetic `twilio-voice:...` channel).
 */
class DesktopTwilioChatOwnerExecutor implements TwilioChatOwnerExecutor {
  async runAsOwner<T>(
    state: TwilioChatGraphState,
    realAgentId: string,
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const [
      { ApiChatRunFactory },
      { getCurrentUserId },
      { getMCPServerHost },
      { getBackendGraphWebSocketService },
    ] = await Promise.all([
      import('../../../ApiChatRunFactory'),
      import('../../../sullaCloudAuth'),
      import('../../../MCPServerHost'),
      import('../../../../agent/services/BackendGraphWebSocketService'),
    ]);

    const factory = new ApiChatRunFactory(
      getCurrentUserId,
      threadState => getMCPServerHost().registerSession(threadState),
      (agentState, runOp) => {
        const service = getBackendGraphWebSocketService();
        if (service.resolveRunLocation(agentState, realAgentId) !== 'container') {
          return runOp();
        }
        return service.executeOwnerApiGraph(
          agentState,
          realAgentId,
          agentState.metadata.threadId,
          runOp,
          undefined,
          signal,
        );
      },
    );

    return factory.run(state as unknown as import('../../../../agent/nodes/Graph').AgentGraphState, true, operation);
  }
}

/**
 * Default active-run guard checking BackendGraphWebSocketService so voice turns
 * serialize cleanly alongside active UI or delegated turns on the same threadId.
 */
class DesktopTwilioChatActiveRunGuard implements TwilioChatActiveRunGuard {
  async isBusy(threadId: string, agentId: string): Promise<boolean> {
    try {
      const {
        BackendGraphWebSocketService,
        getBackendGraphWebSocketService,
      } = await import('../../../../agent/services/BackendGraphWebSocketService');

      if (BackendGraphWebSocketService.isThreadExecutionOwned(threadId)) {
        return true;
      }

      const service = getBackendGraphWebSocketService();
      return service.hasActiveRun(agentId, threadId) || service.hasActiveRunOnAnotherChannel(agentId, threadId);
    } catch {
      return false;
    }
  }
}

/**
 * Default Desktop IpcMessageBus adapter.
 */
class DesktopTwilioChatMessageBus implements TwilioChatMessageBus {
  private bus: {
    onMessage(channelId: string, handler: (message: TwilioChatBusMessage) => void): (() => void) | null;
    disconnect?(channelId: string): void;
  } | null = null;

  async ensureLoaded(): Promise<void> {
    if (this.bus) {
      return;
    }
    const { getWebSocketClientService } = await import('../../../../agent/services/WebSocketClientService');
    this.bus = getWebSocketClientService() as unknown as {
      onMessage(channelId: string, handler: (message: TwilioChatBusMessage) => void): (() => void) | null;
      disconnect?(channelId: string): void;
    };
  }

  onMessage(channelId: string, handler: (message: TwilioChatBusMessage) => void): (() => void) | null {
    if (!this.bus) {
      return null;
    }
    return this.bus.onMessage(channelId, handler);
  }

  disconnect(channelId: string): void {
    this.bus?.disconnect?.(channelId);
  }
}

/**
 * Executes a single spoken phone-call turn against a real Sulla chat graph.
 *
 * Preserves existing thread agent identity, isolates TTS events onto a
 * dedicated `twilio-voice:<callSid>:<turnId>` channel so Desktop speakers
 * never speak phone replies, streams `speak_dispatch` sentences with zero
 * double-speak fallback, and restores all mutated metadata in `finally`.
 */
export class TwilioChatTurnRunner {
  private static readonly MUTATED_KEYS: readonly MutatedMetadataKey[] = [
    'wsChannel',
    'inputSource',
    'voiceMode',
    'desktopChatVisible',
    'voiceTurnId',
  ];

  private readonly graphProvider: TwilioChatGraphProvider;
  private readonly ownerExecutor: TwilioChatOwnerExecutor;
  private readonly activeRunGuard: TwilioChatActiveRunGuard;
  private readonly messageBus: TwilioChatMessageBus;
  private readonly abortFactory: TwilioChatAbortFactory;
  private readonly sanitizer: SpokenTextSanitizer;
  private readonly defaultAgentId: string;
  private readonly activeRunWaitTimeoutMs: number;
  private readonly activeRunPollIntervalMs: number;
  private readonly timer: TwilioChatTimer;
  private readonly now: () => number;
  private readonly createTurnId: () => string;
  private readonly logger: TwilioVoiceLogger;

  private readonly threadQueues = new Map<string, Promise<void>>();

  constructor(options: TwilioChatTurnRunnerOptions = {}) {
    this.graphProvider = options.graphProvider ?? new DesktopTwilioChatGraphProvider();
    this.ownerExecutor = options.ownerExecutor ?? new DesktopTwilioChatOwnerExecutor();
    this.activeRunGuard = options.activeRunGuard ?? new DesktopTwilioChatActiveRunGuard();
    this.messageBus = options.messageBus ?? new DesktopTwilioChatMessageBus();
    this.abortFactory = options.abortFactory ?? { create: () => new AbortService() };
    this.sanitizer = options.sanitizer ?? new SpokenTextSanitizer();
    this.defaultAgentId = options.defaultAgentId?.trim() || DEFAULT_AGENT_ID;
    this.activeRunWaitTimeoutMs = TwilioChatTurnRunner.normalizePositiveMs(
      options.activeRunWaitTimeoutMs,
      DEFAULT_ACTIVE_RUN_WAIT_TIMEOUT_MS,
      'activeRunWaitTimeoutMs',
    );
    this.activeRunPollIntervalMs = TwilioChatTurnRunner.normalizePositiveMs(
      options.activeRunPollIntervalMs,
      DEFAULT_ACTIVE_RUN_POLL_INTERVAL_MS,
      'activeRunPollIntervalMs',
    );
    this.timer = options.timer ?? {
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: handle => clearTimeout(handle),
    };
    this.now = options.now ?? (() => Date.now());
    this.createTurnId = options.createTurnId ?? (() => crypto.randomUUID());
    this.logger = options.logger ?? {};
  }

  /**
   * Runs one spoken turn on `input.threadId`, serialized per thread.
   */
  async runTurn(input: TwilioChatTurnInput): Promise<TwilioChatTurnResult> {
    const threadId = typeof input.threadId === 'string' ? input.threadId.trim() : '';
    if (!threadId) {
      throw new Error('TwilioChatTurnRunner.runTurn requires a non-empty threadId');
    }

    const transcript = typeof input.transcript === 'string' ? input.transcript.trim() : '';
    const fallbackAgentId = input.defaultAgentId?.trim() || this.defaultAgentId;
    if (!transcript) {
      return {
        finalSpokenText: '',
        emittedSentenceCount: 0,
        agentId: fallbackAgentId,
        aborted: Boolean(input.signal?.aborted),
      };
    }

    return this.serializeThread(threadId, () => this.executeSerializedTurn({
      ...input,
      threadId,
      transcript,
      defaultAgentId: fallbackAgentId,
    }));
  }

  private async serializeThread<T>(threadId: string, operation: () => Promise<T>): Promise<T> {
    const prior = this.threadQueues.get(threadId) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });

    const tail = prior.catch(() => undefined).then(() => current);
    this.threadQueues.set(threadId, tail);

    await prior.catch(() => undefined);

    try {
      return await operation();
    } finally {
      releaseCurrent();
      if (this.threadQueues.get(threadId) === tail) {
        this.threadQueues.delete(threadId);
      }
    }
  }

  private async executeSerializedTurn(input: TwilioChatTurnInput & { defaultAgentId: string }): Promise<TwilioChatTurnResult> {
    if (input.signal?.aborted) {
      return {
        finalSpokenText: '',
        emittedSentenceCount: 0,
        agentId: input.defaultAgentId,
        aborted: true,
      };
    }

    if (this.messageBus instanceof DesktopTwilioChatMessageBus) {
      await this.messageBus.ensureLoaded();
    }

    const { handle, resolvedAgentId } = await this.resolveGraphPreservingIdentity(
      input.threadId,
      input.defaultAgentId,
    );

    await this.waitForExternalActiveRun(input.threadId, resolvedAgentId, input.signal);

    if (input.signal?.aborted) {
      return {
        finalSpokenText: '',
        emittedSentenceCount: 0,
        agentId: resolvedAgentId,
        aborted: true,
      };
    }

    const { graph, state } = handle;
    const turnId = this.createTurnId();
    const dedicatedVoiceChannel = `${ TWILIO_VOICE_CHANNEL_PREFIX }${ input.callSid }:${ turnId }`;
    const turnAbort = this.abortFactory.create();
    const metadataSnapshot = this.captureMetadataSnapshot(state);
    const messagesCountBeforeTurn = Array.isArray(state.messages) ? state.messages.length : 0;

    let aborted = false;
    let emittedSentenceCount = 0;
    const emittedSentences: string[] = [];

    const onExternalAbort = () => {
      aborted = true;
      try {
        turnAbort.abort();
      } catch {
        // Ignore abort callback errors during barge-in or hangup.
      }
    };

    if (input.signal) {
      if (input.signal.aborted) {
        onExternalAbort();
      } else {
        input.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let unsubscribe: (() => void) | null = null;

    try {
      if (aborted || turnAbort.signal?.aborted) {
        return {
          finalSpokenText: '',
          emittedSentenceCount: 0,
          agentId: resolvedAgentId,
          aborted: true,
        };
      }

      unsubscribe = this.messageBus.onMessage(dedicatedVoiceChannel, (message) => {
        if (aborted || input.signal?.aborted || turnAbort.signal?.aborted) {
          return;
        }
        if (message?.type !== 'speak_dispatch') {
          return;
        }
        const data = message.data;
        if (!data || typeof data !== 'object' || typeof data.text !== 'string') {
          return;
        }
        if (data.thread_id !== undefined && data.thread_id !== input.threadId) {
          return;
        }
        if (data.voiceTurnId !== undefined && data.voiceTurnId !== null && data.voiceTurnId !== turnId) {
          return;
        }

        const clean = this.sanitizer.sanitize(data.text);
        if (!clean) {
          return;
        }

        emittedSentenceCount += 1;
        emittedSentences.push(clean);
        input.onSentence?.(clean);
      });

      this.applyTurnMetadata(state, dedicatedVoiceChannel, turnId, turnAbort);

      state.messages.push({
        id: `twilio-voice-${ turnId }`,
        role: 'user',
        content: input.transcript,
        timestamp: this.now(),
        metadata: {
          source: 'twilio-voice',
          callSid: input.callSid,
          inputSource: 'voice',
        },
      });

      state.metadata.cycleComplete = false;
      state.metadata.waitingForUser = false;

      try {
        await this.ownerExecutor.runAsOwner(
          state,
          resolvedAgentId,
          () => graph.execute(state, 'input_handler'),
          turnAbort.signal ?? input.signal,
        );
      } catch (err) {
        if (aborted || input.signal?.aborted || turnAbort.signal?.aborted || TwilioChatTurnRunner.isAbortError(err)) {
          aborted = true;
          return {
            finalSpokenText: emittedSentences.join(' ').trim(),
            emittedSentenceCount,
            agentId: resolvedAgentId,
            aborted: true,
          };
        }
        throw err;
      }

      if (aborted || input.signal?.aborted || turnAbort.signal?.aborted) {
        aborted = true;
        return {
          finalSpokenText: emittedSentences.join(' ').trim(),
          emittedSentenceCount,
          agentId: resolvedAgentId,
          aborted: true,
        };
      }

      if (emittedSentenceCount === 0) {
        const fallbackText = this.extractFallbackSpokenText(state, messagesCountBeforeTurn);
        if (fallbackText) {
          const sentences = this.sanitizer.splitIntoSpokenSentences(fallbackText);
          const toEmit = sentences.length > 0 ? sentences : [fallbackText];
          for (const sentence of toEmit) {
            if (aborted || input.signal?.aborted || turnAbort.signal?.aborted) {
              aborted = true;
              break;
            }
            emittedSentenceCount += 1;
            emittedSentences.push(sentence);
            input.onSentence?.(sentence);
          }
        }
      }

      return {
        finalSpokenText: emittedSentences.join(' ').trim(),
        emittedSentenceCount,
        agentId: resolvedAgentId,
        aborted,
      };
    } finally {
      input.signal?.removeEventListener('abort', onExternalAbort);

      try {
        unsubscribe?.();
      } catch {
        // Ignore bus unsubscribe errors.
      }
      try {
        this.messageBus.disconnect?.(dedicatedVoiceChannel);
      } catch {
        // Ignore bus disconnect errors.
      }

      this.restoreMetadataSnapshot(state, metadataSnapshot);
      state.metadata.waitingForUser = true;
      state.metadata.cycleComplete = true;
      state.metadata.consecutiveSameNode = 0;
      state.metadata.iterations = 0;
    }
  }

  private async resolveGraphPreservingIdentity(
    threadId: string,
    defaultAgentId: string,
  ): Promise<{ handle: TwilioChatGraphHandle; resolvedAgentId: string }> {
    const existing = this.graphProvider instanceof DesktopTwilioChatGraphProvider
      ? await this.graphProvider.resolveExistingAsync(threadId)
      : this.graphProvider.getExisting(threadId);

    if (existing) {
      const existingAgentId = TwilioChatTurnRunner.extractExistingAgentId(existing.state);
      return {
        handle: existing,
        resolvedAgentId: existingAgentId ?? defaultAgentId,
      };
    }

    const created = await this.graphProvider.getOrCreate(defaultAgentId, threadId);
    const resolvedAgentId = TwilioChatTurnRunner.extractExistingAgentId(created.state) ?? defaultAgentId;
    return {
      handle: created,
      resolvedAgentId,
    };
  }

  private async waitForExternalActiveRun(
    threadId: string,
    agentId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = this.now() + this.activeRunWaitTimeoutMs;

    while (await this.activeRunGuard.isBusy(threadId, agentId)) {
      if (signal?.aborted) {
        return;
      }
      if (this.now() >= deadline) {
        this.logger.warn?.('[TwilioChatTurnRunner] Timed out waiting for active run on thread', {
          threadId,
          agentId,
        });
        throw new Error(`Thread "${ threadId }" is busy with another active run.`);
      }
      await this.delay(this.activeRunPollIntervalMs, signal);
    }
  }

  private delay(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        this.timer.clearTimeout(handle);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const handle = this.timer.setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  private captureMetadataSnapshot(state: TwilioChatGraphState): MetadataSnapshot {
    const metadata = state.metadata as Record<string, unknown>;
    const entries = TwilioChatTurnRunner.MUTATED_KEYS.map(key => ({
      key,
      present: Object.prototype.hasOwnProperty.call(metadata, key),
      value: metadata[key],
    }));

    const hadOptions = Object.prototype.hasOwnProperty.call(metadata, 'options') &&
      metadata.options !== null &&
      typeof metadata.options === 'object';
    const optionsObj = hadOptions ? (metadata.options as Record<string, unknown>) : undefined;
    const hadAbort = Boolean(optionsObj && Object.prototype.hasOwnProperty.call(optionsObj, 'abort'));
    const prevAbort = optionsObj?.abort as TwilioChatAbortHandle | undefined;

    return {
      entries,
      hadOptions,
      hadAbort,
      prevAbort,
    };
  }

  private applyTurnMetadata(
    state: TwilioChatGraphState,
    dedicatedVoiceChannel: string,
    turnId: string,
    turnAbort: TwilioChatAbortHandle,
  ): void {
    state.metadata.wsChannel = dedicatedVoiceChannel;
    state.metadata.inputSource = 'voice';
    state.metadata.voiceMode = 'voice';
    state.metadata.desktopChatVisible = false;
    state.metadata.voiceTurnId = turnId;
    if (!state.metadata.options || typeof state.metadata.options !== 'object') {
      state.metadata.options = {};
    }
    state.metadata.options.abort = turnAbort;
  }

  private restoreMetadataSnapshot(state: TwilioChatGraphState, snapshot: MetadataSnapshot): void {
    const metadata = state.metadata as Record<string, unknown>;
    for (const { key, present, value } of snapshot.entries) {
      if (present) {
        metadata[key] = value;
      } else {
        delete metadata[key];
      }
    }

    if (!snapshot.hadOptions) {
      delete metadata.options;
      return;
    }

    if (state.metadata.options && typeof state.metadata.options === 'object') {
      if (snapshot.hadAbort) {
        state.metadata.options.abort = snapshot.prevAbort;
      } else {
        delete state.metadata.options.abort;
      }
    }
  }

  private extractFallbackSpokenText(state: TwilioChatGraphState, messagesCountBeforeTurn: number): string {
    const candidates: string[] = [];
    const agentMeta = state.metadata.agent;

    if (typeof agentMeta?.response === 'string' && agentMeta.response.trim()) {
      candidates.push(agentMeta.response.trim());
    }
    if (typeof agentMeta?.status_report === 'string' && agentMeta.status_report.trim()) {
      candidates.push(agentMeta.status_report.trim());
    }
    if (typeof state.metadata.finalSummary === 'string' && state.metadata.finalSummary.trim()) {
      candidates.push(state.metadata.finalSummary.trim());
    }

    if (Array.isArray(state.messages) && state.messages.length > messagesCountBeforeTurn) {
      const turnMessages = state.messages.slice(messagesCountBeforeTurn);
      for (let i = turnMessages.length - 1; i >= 0; i--) {
        const msg = turnMessages[i];
        if (msg?.role !== 'assistant' || msg.content === undefined || msg.content === null) {
          continue;
        }
        const raw = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
        if (raw.trim()) {
          candidates.push(raw.trim());
          break;
        }
      }
    }

    for (const raw of candidates) {
      const clean = this.sanitizer.sanitize(raw);
      if (clean) {
        return clean;
      }
    }

    // Deterministically unwrap <overheard> only when no other spoken content exists.
    for (const raw of candidates) {
      const unwrapped = TwilioChatTurnRunner.unwrapOverheard(raw);
      if (unwrapped) {
        const clean = this.sanitizer.sanitize(unwrapped);
        if (clean) {
          return clean;
        }
      }
    }

    return '';
  }

  private static extractExistingAgentId(state: TwilioChatGraphState): string | null {
    const rawAgentId = typeof state.metadata?.agentId === 'string' ? state.metadata.agentId.trim() : '';
    if (rawAgentId && !rawAgentId.startsWith(TWILIO_VOICE_CHANNEL_PREFIX)) {
      return rawAgentId;
    }
    const rawWsChannel = typeof state.metadata?.wsChannel === 'string' ? state.metadata.wsChannel.trim() : '';
    if (rawWsChannel && !rawWsChannel.startsWith(TWILIO_VOICE_CHANNEL_PREFIX)) {
      return rawWsChannel;
    }
    return null;
  }

  private static unwrapOverheard(raw: string): string {
    const chunks: string[] = [];
    const matcher = new RegExp(OVERHEARD_TAG_RE.source, 'gi');
    let match = matcher.exec(raw);
    while (match !== null) {
      const inner = match[1].trim();
      if (inner) {
        chunks.push(inner);
      }
      match = matcher.exec(raw);
    }
    return chunks.join(' ').trim();
  }

  private static isAbortError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
      return false;
    }
    const name = (error as { name?: unknown }).name;
    return name === 'AbortError';
  }

  private static normalizePositiveMs(value: number | undefined, fallback: number, name: string): number {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new RangeError(`${ name } must be a positive finite number.`);
    }
    return value;
  }
}

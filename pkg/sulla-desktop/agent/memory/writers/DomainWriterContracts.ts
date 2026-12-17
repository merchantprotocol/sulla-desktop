// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MemoryDomain } from '../writerInbox/MemoryDomainCatalog';
import type {
  MultiDomainObservationBookmarkAdvance,
  MultiDomainObservationBookmarkAdvanceResult,
} from '../MultiDomainObservationContracts';
import type { WriterConversationRef, WriterMaterialMessage } from '../../app/Repositories/DomainWriterMaterialRepository';
import type { BaseThreadState } from '../../nodes/Graph';
import type {
  DomainWriterRuntimeDecision,
  SupportedDomainWriterRuntimeDecision,
} from './DomainWriterRuntimePolicy';

/** One model run of a domain writer over one reviewed range. */
export interface DomainWriterRunRequest {
  domain: MemoryDomain;
  /** The writer's stable memory-writer:<domain>:<bootEpoch> id; provider sessions resume on it. */
  threadId: string;
  /** The domain prompt, byte-identical on every run. */
  systemPrompt: string;
  /** The flattened range as one observer message. */
  userMessage: string;
  /** The canonical domain-memory tool allowlist (subset of DomainMemoryToolCatalog.NAMES). */
  tools: readonly string[];
  /** Aborted when the writer stops; the runner stops the model call and rejects. */
  signal?: AbortSignal;
}

export interface DomainWriterRunResult {
  /** True when the model finished the range with a reply; false means nothing can be trusted as reviewed. */
  completed: boolean;
  /** The provider CLI compacted its own context during the run. The writer resets instead of keeping it. */
  providerCompacted: boolean;
}

export interface DomainWriterGraphRunner {
  run(request: DomainWriterRunRequest): Promise<DomainWriterRunResult>;
}

/** Reads the latest prompt size of a writer thread from its per-turn provider usage. */
export interface WriterContextUsageProbe {
  /** Prompt tokens of the latest provider turn on this thread, or null when unknown. */
  lastPromptTokens(threadId: string): Promise<number | null>;
}

/** Forgets the provider session stored for a retired writer thread. */
export interface WriterProviderSessionDropper {
  drop(threadId: string): Promise<void>;
}

export interface WriterMaterialSource {
  conversationsForThread(threadId: string): Promise<WriterConversationRef[]>;
  messagesAfter(conversationId: string, afterSeq: string, limit: number): Promise<WriterMaterialMessage[]>;
}

export interface WriterBookmarkStore {
  lastReviewedSeq(domain: MemoryDomain, conversationId: string): Promise<string>;
  advance(request: MultiDomainObservationBookmarkAdvance): Promise<MultiDomainObservationBookmarkAdvanceResult>;
}

export interface WriterLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

export interface WriterTimerPort {
  set(callback: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

/** Whether the writers may drain right now (memoryEngine is 'multi-domain' and definition is enabled). Checked before every claim and thread. */
export interface WriterEnabledGate {
  isEnabled(): Promise<boolean>;
}

/** Resolves the current byte-stable system prompt for a domain memory writer turn. */
export interface DomainWriterPromptSource {
  promptFor(domain: MemoryDomain): Promise<string> | string;
}

/** Resolves the current canonical allowed domain-memory tool names for a writer turn. */
export interface DomainWriterToolSource {
  allowedTools(): Promise<readonly string[]> | readonly string[];
}

/** Request parameters for running a single domain memory writer turn inside the shared container. */
export interface WriterContainerTurnRequest {
  readonly threadId:          string;
  readonly provider:          string;
  readonly requiredBinaries?: ReadonlySet<string>;
  readonly signal?:           AbortSignal;
}

/** Runtime execution wrapper running one domain memory writer turn inside the shared container. */
export interface WriterContainerTurnRunner {
  runInContainer<T>(request: WriterContainerTurnRequest, action: () => Promise<T>): Promise<T>;
}

/** Runtime policy port deciding how a domain memory writer turn executes. */
export interface DomainWriterRuntimePolicyPort {
  decide(state?: BaseThreadState): Promise<DomainWriterRuntimeDecision>;
  decideOrThrow(state?: BaseThreadState): Promise<SupportedDomainWriterRuntimeDecision>;
}

/** Lifecycle control surface exposed by `MemoryWriterRunner`. */
export interface MemoryWriterRunnerLifecycle {
  wakeAll(): void;
  abortActiveTurns(): void;
  stop(timeoutMs?: number): Promise<void>;
}

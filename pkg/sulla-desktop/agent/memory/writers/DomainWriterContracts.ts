// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MemoryDomain } from '../writerInbox/MemoryDomainCatalog';
import type {
  MultiDomainObservationBookmarkAdvance,
  MultiDomainObservationBookmarkAdvanceResult,
} from '../MultiDomainObservationContracts';
import type { WriterConversationRef, WriterMaterialMessage } from '../../app/Repositories/DomainWriterMaterialRepository';

/** One model run of a domain writer over one reviewed range. */
export interface DomainWriterRunRequest {
  domain: MemoryDomain;
  /** The writer's stable memory-writer:<domain>:<bootEpoch> id; provider sessions resume on it. */
  threadId: string;
  /** The domain prompt, byte-identical on every run. */
  systemPrompt: string;
  /** The flattened range as one observer message. */
  userMessage: string;
  /** The normal tool allowance, passed through allowedToolNames unchanged. */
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

/** Whether the writers may drain right now (memoryEngine is 'multi-domain'). Checked before every claim. */
export interface WriterEnabledGate {
  isEnabled(): Promise<boolean>;
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Extractor — two-way module interface for the ChatController.
 *
 * Each extractor modifies the prompt going IN to the LLM and cleans
 * the response coming OUT. Extractors dispatch their own extracted
 * data to the frontend independently and are unit-testable in isolation.
 *
 * Lifecycle per LLM call:
 *   1. controller calls reset()
 *   2. controller calls enrichPrompt() → extractor appends its directives
 *   3. LLM streams → controller calls processChunk() for each token
 *   4. LLM completes → controller calls processComplete() on full text
 */

import type { NormalizedResponse } from '../languagemodels/BaseLanguageModel';
import type { BaseThreadState } from '../nodes/Graph';

// ─── Types ──────────────────────────────────────────────────────

export interface StreamContext {
  state:    BaseThreadState;
  threadId: string;
  channel:  string;
}

/**
 * Function that dispatches data to the frontend via WebSocket.
 * Provided by the ChatController so extractors don't need WebSocket access.
 */
export type DispatchFn = (
  state: BaseThreadState,
  type: string,
  data: Record<string, unknown>,
) => Promise<boolean>;

/**
 * Function that sends a chat message to the frontend UI.
 * Used by ThinkingExtractor to dispatch thinking bubbles, and by
 * CitationExtractor to attach a structured `citations` payload that
 * rides alongside the usual content/role/kind fields on the WS event.
 */
export type ChatMessageFn = (
  state:    BaseThreadState,
  content:  string,
  role:     'assistant' | 'system',
  kind:     string,
  extras?:  Record<string, unknown>,
) => Promise<boolean>;

/**
 * Function that logs voice events to ConversationLogger.
 * Uses the VOICE:<COMPONENT>:<EVENT> tag format.
 */
export type VoiceLogFn = (
  state: BaseThreadState,
  component: string,
  event: string,
  data?: Record<string, unknown>,
) => void;

// ─── Interface ──────────────────────────────────────────────────

export interface Extractor {
  readonly name: string;

  /** Modify the system prompt before it goes to the LLM. */
  enrichPrompt(systemPrompt: string, ctx: StreamContext): string;

  /** Process a streaming chunk in real-time. Returns the cleaned chunk. */
  processChunk(chunk: string, ctx: StreamContext): string;

  /**
   * Process the complete LLM response after streaming ends.
   * May mutate reply.content (strip tags). Returns cleaned text.
   */
  processComplete(reply: NormalizedResponse, ctx: StreamContext): string;

  /** Reset internal state between LLM calls (buffers, flags). */
  reset(): void;

  /** Save transient parser state before a provider request so an abandoned stream can be undone. */
  checkpointStream?(): unknown;

  /** Restore transient parser state after the provider explicitly abandons a response. */
  restoreStream?(checkpoint: unknown): void;
}

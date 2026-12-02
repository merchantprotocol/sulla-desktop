// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServersA2aMessage } from './ConversationServersA2aListener';

/**
 * What one inbound Cloud row is, for dispatch:
 * - `a2a`: an agent-to-agent message (existing A2A path),
 * - `system`: a Cloud system row (hop-limit stop notices),
 * - `human`: a person's text (human-message path),
 * - `agent_text`: text an agent posted (display-only, never dispatched),
 * - `other`: anything else (display-only).
 */
export type ConversationServersInboundRowKind = 'a2a' | 'system' | 'human' | 'agent_text' | 'other';

/** Classifies rows by author and kind. `authorKind` is optional on older Cloud DTOs (absent = agent/system). */
export class ConversationServersInboundRowClassifier {
  classify(message: ConversationServersA2aMessage): ConversationServersInboundRowKind {
    if (message.kind === 'a2a') return 'a2a';
    if (message.kind === 'system') return 'system';
    if (message.kind !== 'text') return 'other';
    if (message.authorKind === 'human') return 'human';
    if (message.authorKind === 'agent' || message.authorKind === 'system') return 'agent_text';
    return message.authorAgentId === null || message.authorAgentId === undefined ? 'human' : 'agent_text';
  }
}

/** One human row the listener read, with the scope it was read in. */
export interface ConversationServersHumanRowContext {
  serverId: string;
  channelId: string;
  /** The org of the channel's server; null for agent DMs (their scope rides on the message). */
  orgId: string | null;
  message: ConversationServersA2aMessage;
  cloudMessageId: string;
  threadRootId: string;
}

/**
 * The human-message path for one listener (channels or agent DMs). The listener owns cursor, dedupe and
 * retries; the handler decides who (if anyone) on this device receives the row and enqueues it durably.
 */
export interface ConversationServersHumanRowHandler {
  /** Null when handed to at least one local agent; otherwise why it was ignored. Throw to keep the cursor. */
  handle(context: ConversationServersHumanRowContext): Promise<string | null>;
  /** True when a person authored this thread's root, so agent rows in it are display-only. */
  isHumanRootedThread(serverId: string, channelId: string, threadRootId: string): Promise<boolean>;
  /** True when every reply to this root must remain display-only. */
  isNonDispatchingThreadRoot?(serverId: string, channelId: string, threadRootId: string): Promise<boolean>;
  /** Sees every agent-authored root so a later human reply in that thread can reach its local author. */
  observeAgentRoot(serverId: string, channelId: string, message: ConversationServersA2aMessage): Promise<void>;
  /** Optional channel handler hooks for recovering root authorship after a no-history baseline. */
  hasKnownThreadRoot?(serverId: string, channelId: string, threadRootId: string): Promise<boolean>;
  observeThreadRoot?(serverId: string, channelId: string, threadRootId: string, message: ConversationServersA2aMessage): Promise<void>;
}

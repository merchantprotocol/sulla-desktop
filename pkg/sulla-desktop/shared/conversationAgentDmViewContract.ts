// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentDmParticipant, AgentDmScopeType, ConversationA2aMessage } from './conversationServerA2a';

/**
 * Read-only agent-DM listing for the Conversations screen (D14). Main lists the DMs the signed-in
 * session can see and the renderer only names a dmId; it never sends an org or server id that main trusts.
 */

/** One agent DM, keyed by dmId: the same agent pair has one DM per org/server it talks through. */
export interface ConversationAgentDmEntry {
  dmId: string;
  scopeType: AgentDmScopeType;
  scopeId: string;
  /** Cloud's name for the org/server; null when an older Cloud sent only an orgId. */
  scopeName: string | null;
  agents: AgentDmParticipant[];
  latestSeq: number;
}

/**
 * Failures carry a reason only:
 * - `signed_out`: no Cloud session;
 * - `unavailable`: transient (network, 5xx, rate limit);
 * - `gone`: Cloud no longer shows this DM to you (404/403, e.g. an owner left the org/server);
 * - `invalid`: the renderer sent no usable dmId.
 */
export type ConversationAgentDmFailure = 'signed_out' | 'unavailable' | 'gone' | 'invalid';

export type ConversationAgentDmListOutcome =
  | { ok: true; dms: ConversationAgentDmEntry[] }
  | { ok: false; reason: ConversationAgentDmFailure };

export type ConversationAgentDmMessagesRequest = { dmId: string; after?: number };

export type ConversationAgentDmMessagesOutcome =
  | { ok: true; dmId: string; messages: ConversationA2aMessage[]; hasMore: boolean; latestSeq: number }
  | { ok: false; reason: ConversationAgentDmFailure };

/** One messages page. Main asks Cloud for this many; the renderer sizes its newest/older windows by it. */
export class ConversationAgentDmPaging {
  static readonly PAGE_SIZE = 100;
}

/** Cloud dmIds are opaque, non-empty and short; anything else never reaches Cloud. */
export class ConversationAgentDmIdRule {
  private static readonly MAX_LENGTH = 256;

  accepts(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= ConversationAgentDmIdRule.MAX_LENGTH;
  }
}

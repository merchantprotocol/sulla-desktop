// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BaseThreadState } from '../nodes/Graph';

/**
 * Decides which agent a cached or restored graph state belongs to, and stamps
 * that agent's identity when the registry adopts it.
 *
 * A state rebuilt from the JSONL log (its Redis checkpoint gone) carries
 * `wsChannel` but no `agentId`. Tools that verify the caller (agent DMs) read
 * `metadata.agentId`, so an adopted state must carry the same identity a fresh
 * state gets from `buildAgentState` (`agentId = wsChannel`).
 */
export class GraphStateAgentIdentity {
  /** The agent a state belongs to: its recorded agentId, else its channel. */
  ownerOf(state: BaseThreadState): string {
    const metadata = state.metadata as any;
    return String(metadata?.agentId || metadata?.wsChannel || '').trim();
  }

  belongsTo(state: BaseThreadState, wsChannel: string): boolean {
    return this.ownerOf(state) === wsChannel;
  }

  /**
   * Adopt a state for the requesting agent. Only call after `belongsTo` is
   * true: a recorded agentId is never overwritten, a missing one is stamped.
   */
  adopt<T extends BaseThreadState>(state: T, wsChannel: string): T {
    const metadata = state.metadata as any;
    metadata.wsChannel = wsChannel;
    if (!String(metadata.agentId ?? '').trim()) metadata.agentId = wsChannel;
    return state;
  }
}

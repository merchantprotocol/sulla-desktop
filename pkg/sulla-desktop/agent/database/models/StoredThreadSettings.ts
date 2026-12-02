// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { LiveThreadStateMerge } from '../../../shared/LiveThreadStateMerge';

import type { ChatThreadState, Queryable } from './ConversationThreadStore';

/**
 * Resolves the thread state a save stores in conversation_history.thread_state.
 *
 * A renderer that has not read a thread's stored copy yet (a tab restoring
 * from the database whose read is still pending, timed out, or was cut short by
 * a closed tab or /new) only knows placeholder settings. Its save is marked
 * with `settingsPatch`: what the live chat deliberately set. Such a save must
 * not replace the stored state, so it is merged by the same rule the renderer's
 * restore uses (LiveThreadStateMerge): stored settings except the patched
 * fields; queue, staged and artifacts merged by id. A save without the mark is
 * a complete state and is stored as it is. Runs inside the save's transaction,
 * after the thread's advisory lock, so the read-modify-write is serialised.
 */
export class StoredThreadSettings {
  constructor(private readonly db: Queryable, private readonly merge = new LiveThreadStateMerge()) {}

  /** The state to store for `headerId` (messages are stripped by the caller). */
  async resolve(headerId: string, state: ChatThreadState): Promise<ChatThreadState> {
    const patch = state?.settingsPatch;
    const { settingsPatch: _patch, ...incoming } = state ?? {} as ChatThreadState;
    if (!patch || typeof patch !== 'object') return incoming as ChatThreadState;
    const existing = await this.stored(headerId);
    // Nothing stored yet: there is nothing to overwrite.
    if (!existing) return incoming as ChatThreadState;
    const merged = this.merge.state(existing, state) as ChatThreadState;
    return {
      ...merged,
      // Partial-history provenance stays with the incoming write (the store strips it).
      ...(incoming.partialHistory === true ? { partialHistory: true } : {}),
      // Message rows are written separately; the incoming ones are this save's rows.
      thread: { ...merged.thread, id: incoming.thread.id, messages: incoming.thread.messages },
    };
  }

  private async stored(headerId: string): Promise<ChatThreadState | null> {
    const result = await this.db.query('SELECT thread_state FROM conversation_history WHERE id = $1', [headerId]);
    const state = result.rows[0]?.thread_state;
    return state && typeof state === 'object' && state.thread && typeof state.thread === 'object' ? state as ChatThreadState : null;
  }
}

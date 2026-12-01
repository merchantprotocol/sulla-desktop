// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatThreadState, Queryable } from './ConversationThreadStore';

/** Thread fields a `settingsPatch` may carry, besides the top-level `model`. */
const THREAD_FIELDS = ['title', 'providerId', 'agentId', 'runLocation'] as const;

/**
 * Resolves the thread state a save stores in conversation_history.thread_state.
 *
 * A renderer that has not read a thread's stored settings yet (a tab restoring
 * from the database whose read is still pending, timed out, or was cut short by
 * a closed tab or /new) only knows placeholder title, model, provider and agent.
 * Its save is marked with `settingsPatch`: the fields a person changed. Such a
 * save must not replace the stored settings, so the stored state is kept and
 * only those fields are written over it. A save without the mark is a complete
 * state and is stored as it is. Runs inside the save's transaction, after the
 * thread's advisory lock, so the read-modify-write is serialised.
 */
export class StoredThreadSettings {
  constructor(private readonly db: Queryable) {}

  /** The state to store for `headerId` (messages are stripped by the caller). */
  async resolve(headerId: string, state: ChatThreadState): Promise<ChatThreadState> {
    const { settingsPatch: patch, ...incoming } = state ?? {} as ChatThreadState;
    if (!patch || typeof patch !== 'object') return incoming as ChatThreadState;
    const existing = await this.stored(headerId);
    // Nothing stored yet: there are no settings to overwrite.
    if (!existing) return incoming as ChatThreadState;
    return this.merge(existing, incoming as ChatThreadState, patch);
  }

  private merge(existing: ChatThreadState, incoming: ChatThreadState, patch: Record<string, unknown>): ChatThreadState {
    const thread: Record<string, unknown> = { ...existing.thread };
    for (const key of THREAD_FIELDS) if (key in patch) thread[key] = patch[key];
    // The backend thread belongs to the live tab; keep the stored one only when the save has none.
    const backendThreadId = incoming.thread?.backendThreadId ?? existing.thread?.backendThreadId;
    if (backendThreadId) thread.backendThreadId = backendThreadId;
    return {
      ...existing,
      ...(patch.model && typeof patch.model === 'object' ? { model: patch.model } : {}),
      // Partial-history provenance stays with the incoming write (the store strips it).
      ...(incoming.partialHistory === true ? { partialHistory: true } : {}),
      thread: { ...thread, id: incoming.thread.id, messages: incoming.thread.messages } as ChatThreadState['thread'],
    };
  }

  private async stored(headerId: string): Promise<ChatThreadState | null> {
    const result = await this.db.query('SELECT thread_state FROM conversation_history WHERE id = $1', [headerId]);
    const state = result.rows[0]?.thread_state;
    return state && typeof state === 'object' && state.thread && typeof state.thread === 'object' ? state as ChatThreadState : null;
  }
}

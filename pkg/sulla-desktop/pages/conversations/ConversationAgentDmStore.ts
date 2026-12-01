// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { reactive } from 'vue';
import type {
  ConversationAgentDmEntry,
  ConversationAgentDmFailure,
  ConversationAgentDmListOutcome,
  ConversationAgentDmMessagesOutcome,
  ConversationAgentDmMessagesRequest,
} from '../../shared/conversationAgentDmViewContract';
import { ConversationAgentDmPaging } from '../../shared/conversationAgentDmViewContract';
import type { ConversationA2aMessage } from '../../shared/conversationServerA2a';

/** The renderer's read-only agent-DM bridge. It names a dmId at most; main asks Cloud with the session. */
export interface ConversationAgentDmIpc {
  list(): Promise<ConversationAgentDmListOutcome>;
  messages(request: ConversationAgentDmMessagesRequest): Promise<ConversationAgentDmMessagesOutcome>;
  /** The `agent-dms` live nudge for one dmId; returns an unsubscribe. */
  onChanged(listener: (dmId: string) => void): () => void;
}

export interface ConversationAgentDmStoreState {
  dms: ConversationAgentDmEntry[];
  loading: boolean;
  error: string | null;
  selectedDmId: string | null;
  /** Messages per dmId, ascending by seq (roots and replies). */
  messages: Record<string, ConversationA2aMessage[]>;
  messagesLoading: boolean;
  messagesError: string | null;
  /**
   * Per dmId, the seq at and below which nothing is loaded yet (the older-history cursor). 0 means the
   * first message is loaded; above 0 the pane offers "Load older messages".
   */
  olderCursor: Record<string, number>;
  loadingOlder: boolean;
}

/**
 * The agent DMs the human can read, keyed by dmId (the same agent pair has one DM per org/server).
 * A DM that Cloud stops listing, or answers 404/403 for (an owner left the scope), leaves the view.
 */
export class ConversationAgentDmStore {
  readonly state: ConversationAgentDmStoreState = reactive({
    dms: [], loading: false, error: null, selectedDmId: null, messages: {}, messagesLoading: false, messagesError: null, olderCursor: {}, loadingOlder: false,
  });

  private listGeneration = 0;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly ipc: ConversationAgentDmIpc | null) {}

  get available(): boolean { return this.ipc !== null }

  selected(): ConversationAgentDmEntry | null {
    return this.state.dms.find(dm => dm.dmId === this.state.selectedDmId) ?? null;
  }

  messagesFor(dmId: string): readonly ConversationA2aMessage[] {
    return this.state.messages[dmId] ?? [];
  }

  /** True while older messages than the loaded ones exist (Cloud seqs start at 1). */
  hasOlder(dmId: string): boolean {
    return (this.state.olderCursor[dmId] ?? 0) > 0;
  }

  start(): Promise<void> {
    if (!this.ipc) return Promise.resolve();
    this.unsubscribe?.();
    this.unsubscribe = this.ipc.onChanged(dmId => void this.changed(dmId));
    return this.load();
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.listGeneration += 1;
  }

  async load(): Promise<void> {
    if (!this.ipc) return;
    const generation = ++this.listGeneration;
    this.state.loading = true;
    let outcome: ConversationAgentDmListOutcome;
    try {
      outcome = this.listOutcome(await this.ipc.list());
    } catch {
      outcome = { ok: false, reason: 'unavailable' };
    }
    if (generation !== this.listGeneration) return;
    this.state.loading = false;
    if (!outcome.ok) {
      // Signed out: nothing is readable any more. Otherwise keep what is on screen and say why it is stale.
      if (outcome.reason === 'signed_out') this.replace([]);
      this.state.error = this.message(outcome.reason);
      return;
    }
    this.state.error = null;
    this.replace(outcome.dms);
  }

  /**
   * Opens one DM. The first open reads only the newest page: Cloud pages ascending after a seq, so the
   * window starts one page below the DM's latestSeq and anything under it stays behind the older cursor.
   */
  async open(dmId: string): Promise<void> {
    const dm = this.state.dms.find(entry => entry.dmId === dmId);
    if (!dm) return;
    this.state.selectedDmId = dmId;
    this.state.messagesError = null;
    if (this.state.messages[dmId]) {
      await this.fetch(dmId, this.lastSeq(dmId));
      return;
    }
    this.state.messages[dmId] = [];
    const floor = Math.max(0, Math.floor(dm.latestSeq) - ConversationAgentDmPaging.PAGE_SIZE);
    this.state.olderCursor[dmId] = floor;
    await this.fetch(dmId, floor);
  }

  /** The timeline's "Load older messages": reads the page just below the older cursor. */
  async loadOlder(): Promise<void> {
    const dmId = this.state.selectedDmId;
    if (!this.ipc || !dmId || !this.hasOlder(dmId) || this.state.loadingOlder) return;
    const floor = this.state.olderCursor[dmId];
    const after = Math.max(0, floor - ConversationAgentDmPaging.PAGE_SIZE);
    this.state.loadingOlder = true;
    try {
      const outcome = await this.page(dmId, after);
      if (!outcome.ok) { this.fail(dmId, outcome.reason); return }
      if (!this.state.dms.some(dm => dm.dmId === dmId)) return;
      // Only the gap below the cursor is new; anything above it is already loaded and merges by id.
      this.merge(dmId, outcome.messages.filter(message => message.seq <= floor));
      this.state.olderCursor[dmId] = after;
      if (this.state.selectedDmId === dmId) this.state.messagesError = null;
    } finally {
      this.state.loadingOlder = false;
    }
  }

  close(): void {
    this.state.selectedDmId = null;
    this.state.messagesError = null;
  }

  /** Live nudge: the list may have changed (new DM, owner left) and the open DM may have new messages. */
  async changed(dmId: string): Promise<void> {
    await this.load();
    if (dmId === this.state.selectedDmId && this.state.dms.some(dm => dm.dmId === dmId)) await this.fetch(dmId, this.lastSeq(dmId));
  }

  /** Reads forward from a cursor to the newest message; stops only when Cloud has no more or the cursor stalls. */
  private async fetch(dmId: string, after: number | undefined): Promise<void> {
    if (!this.ipc) return;
    this.state.messagesLoading = true;
    let cursor = after;
    try {
      for (;;) {
        const outcome = await this.page(dmId, cursor);
        if (!outcome.ok) { this.fail(dmId, outcome.reason); return }
        if (!this.state.dms.some(dm => dm.dmId === dmId)) return;
        this.merge(dmId, outcome.messages);
        if (this.state.selectedDmId === dmId) this.state.messagesError = null;
        const next = this.lastSeq(dmId);
        if (!outcome.hasMore || next === undefined || (cursor !== undefined && next <= cursor)) return;
        cursor = next;
      }
    } finally {
      this.state.messagesLoading = false;
    }
  }

  private async page(dmId: string, after: number | undefined): Promise<ConversationAgentDmMessagesOutcome> {
    try {
      return this.messagesOutcome(await this.ipc!.messages(after === undefined ? { dmId } : { dmId, after }));
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }

  private fail(dmId: string, reason: ConversationAgentDmFailure): void {
    if (reason === 'gone') this.remove(dmId);
    else if (this.state.selectedDmId === dmId) this.state.messagesError = this.message(reason);
  }

  private replace(dms: readonly ConversationAgentDmEntry[]): void {
    const unique = new Map<string, ConversationAgentDmEntry>();
    for (const dm of dms) if (!unique.has(dm.dmId)) unique.set(dm.dmId, dm);
    this.state.dms = [...unique.values()];
    for (const dmId of Object.keys(this.state.messages)) if (!unique.has(dmId)) delete this.state.messages[dmId];
    for (const dmId of Object.keys(this.state.olderCursor)) if (!unique.has(dmId)) delete this.state.olderCursor[dmId];
    if (this.state.selectedDmId && !unique.has(this.state.selectedDmId)) this.close();
  }

  private remove(dmId: string): void {
    this.replace(this.state.dms.filter(dm => dm.dmId !== dmId));
  }

  private merge(dmId: string, incoming: readonly ConversationA2aMessage[]): void {
    const byId = new Map((this.state.messages[dmId] ?? []).map(message => [message.id, message]));
    for (const message of incoming) byId.set(message.id, message);
    this.state.messages[dmId] = [...byId.values()].sort((left, right) => left.seq - right.seq);
  }

  private lastSeq(dmId: string): number | undefined {
    const messages = this.state.messages[dmId];
    return messages?.length ? messages[messages.length - 1].seq : undefined;
  }

  /** An older main process (or a broken answer) is treated as Cloud being unreachable. */
  private listOutcome(value: unknown): ConversationAgentDmListOutcome {
    const outcome = value as ConversationAgentDmListOutcome | null | undefined;
    if (outcome?.ok === true && Array.isArray(outcome.dms)) return outcome;
    if (outcome?.ok === false && typeof outcome.reason === 'string') return outcome;
    return { ok: false, reason: 'unavailable' };
  }

  private messagesOutcome(value: unknown): ConversationAgentDmMessagesOutcome {
    const outcome = value as ConversationAgentDmMessagesOutcome | null | undefined;
    if (outcome?.ok === true && Array.isArray(outcome.messages)) return outcome;
    if (outcome?.ok === false && typeof outcome.reason === 'string') return outcome;
    return { ok: false, reason: 'unavailable' };
  }

  private message(reason: ConversationAgentDmFailure): string {
    switch (reason) {
    case 'signed_out': return 'Sign in to Sulla Cloud to read agent messages.';
    case 'gone': return 'This agent conversation is no longer available.';
    case 'invalid': return 'This agent conversation could not be opened.';
    default: return 'Agent messages could not be loaded. They will refresh when Cloud is reachable.';
    }
  }
}

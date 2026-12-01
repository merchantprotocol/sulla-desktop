// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { reactive } from 'vue';
import type {
  ConversationAgentDmEntry,
  ConversationAgentDmFailure,
  ConversationAgentDmHumanMessageRequest,
  ConversationAgentDmListOutcome,
  ConversationAgentDmMessagesOutcome,
  ConversationAgentDmMessagesRequest,
  ConversationAgentDmSendOutcome,
} from '../../shared/conversationAgentDmViewContract';
import { ConversationAgentDmPaging } from '../../shared/conversationAgentDmViewContract';
import type { AgentDmParticipant, ConversationA2aMessage } from '../../shared/conversationServerA2a';
import { ConversationAgentDmComposerPolicy } from './ConversationAgentDmComposerPolicy';
import { ConversationComposerEditor } from './ConversationComposerEditor';

/**
 * The renderer's agent-DM bridge. It names a dmId, a recipient and the text at most; main asks Cloud
 * with the session, and Cloud derives the human author from it.
 */
export interface ConversationAgentDmIpc {
  list(): Promise<ConversationAgentDmListOutcome>;
  messages(request: ConversationAgentDmMessagesRequest): Promise<ConversationAgentDmMessagesOutcome>;
  send(request: ConversationAgentDmHumanMessageRequest): Promise<ConversationAgentDmSendOutcome>;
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
  /** Unsent composer text per dmId. */
  drafts: Record<string, string>;
  sending: boolean;
  /** The last refused or unconfirmed send for the open DM, shown in the composer's error line. */
  sendError: string | null;
}

/** One send the human has not seen confirmed yet; a retry of the same text reuses its idempotency key. */
interface PendingAgentDmSend {
  body: string;
  recipientAgentId: string;
  clientMessageId: string;
}

/**
 * The agent DMs the human can read, keyed by dmId (the same agent pair has one DM per org/server).
 * A DM that Cloud stops listing, or answers 404/403 for (an owner left the scope), leaves the view.
 */
export class ConversationAgentDmStore {
  readonly state: ConversationAgentDmStoreState = reactive({
    dms: [], loading: false, error: null, selectedDmId: null, messages: {}, messagesLoading: false, messagesError: null, olderCursor: {}, loadingOlder: false,
    drafts: {}, sending: false, sendError: null,
  });

  private listGeneration = 0;
  private unsubscribe: (() => void) | null = null;
  private readonly pending = new Map<string, PendingAgentDmSend>();

  constructor(
    private readonly ipc: ConversationAgentDmIpc | null,
    private readonly policy: ConversationAgentDmComposerPolicy = new ConversationAgentDmComposerPolicy(),
    private readonly newClientMessageId: () => string = () => globalThis.crypto.randomUUID(),
    private readonly limits: Pick<ConversationComposerEditor, 'maxLength'> = new ConversationComposerEditor(),
  ) {}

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
    if (this.state.selectedDmId !== dmId) this.state.sendError = null;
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
    this.state.sendError = null;
  }

  draft(dmId: string): string {
    return this.state.drafts[dmId] ?? '';
  }

  updateDraft(body: string): void {
    const dmId = this.state.selectedDmId;
    if (dmId) this.state.drafts[dmId] = body;
  }

  canSend(dm: ConversationAgentDmEntry, currentUserId: string | null | undefined): boolean {
    return this.policy.canSend(dm, currentUserId);
  }

  /** The participant the next send in this DM goes to. */
  recipient(dm: ConversationAgentDmEntry, currentUserId: string | null | undefined): AgentDmParticipant | null {
    return this.policy.recipient(dm, this.messagesFor(dm.dmId), currentUserId);
  }

  /**
   * Sends human text to the open DM's recipient (contract part a). Empty or over-limit text never leaves
   * the renderer. Sending the same text again after a failure reuses the first clientMessageId, so Cloud
   * returns the stored row instead of writing a second one.
   */
  async send(body: string, currentUserId: string | null | undefined): Promise<boolean> {
    const dm = this.selected();
    if (!this.ipc || !dm || this.state.sending || !this.policy.canSend(dm, currentUserId)) return false;
    const text = body.trim();
    if (!text || body.length > this.limits.maxLength) return false;
    const recipient = this.policy.recipient(dm, this.messagesFor(dm.dmId), currentUserId);
    if (!recipient) return false;

    const attempt = this.attempt(dm.dmId, text, recipient.registrationId);
    this.state.sending = true;
    this.state.sendError = null;
    let outcome: ConversationAgentDmSendOutcome;
    try {
      outcome = await this.ipc.send({ dmId: dm.dmId, recipientAgentId: attempt.recipientAgentId, body: attempt.body, clientMessageId: attempt.clientMessageId });
    } catch {
      outcome = { ok: false, code: 'cloud_unreachable', retriable: true, outcome: 'unknown', clientMessageId: attempt.clientMessageId };
    } finally {
      this.state.sending = false;
    }
    if (!outcome || outcome.ok !== true) {
      const code = outcome && outcome.ok === false && typeof outcome.code === 'string' ? outcome.code : 'cloud_unreachable';
      if (code === 'dm_not_found') this.remove(dm.dmId);
      if (this.state.selectedDmId === dm.dmId || code === 'dm_not_found') this.state.sendError = this.sendMessage(code);
      return false;
    }
    this.pending.delete(dm.dmId);
    if (this.state.dms.some(entry => entry.dmId === dm.dmId)) this.merge(dm.dmId, [outcome.message]);
    if (this.state.drafts[dm.dmId] === body) delete this.state.drafts[dm.dmId];
    return true;
  }

  /** The pending send for this DM when the text and recipient are unchanged; otherwise a fresh one. */
  private attempt(dmId: string, body: string, recipientAgentId: string): PendingAgentDmSend {
    const pending = this.pending.get(dmId);
    if (pending && pending.body === body && pending.recipientAgentId === recipientAgentId) return pending;
    const next = { body, recipientAgentId, clientMessageId: this.newClientMessageId() };
    this.pending.set(dmId, next);
    return next;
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
    for (const dmId of Object.keys(this.state.drafts)) if (!unique.has(dmId)) delete this.state.drafts[dmId];
    for (const dmId of [...this.pending.keys()]) if (!unique.has(dmId)) this.pending.delete(dmId);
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

  /** Cloud's refusals for a human DM message, in words the composer's error line can show. */
  private sendMessage(code: string): string {
    switch (code) {
    case 'not_owner': return 'Only the people these two agents act for can message here.';
    case 'not_member': return "You and this agent's owner no longer share this organization or server.";
    case 'public_scope': return "Agents in public servers can't be messaged.";
    case 'body_length': return 'Messages can be 1 to 4,000 characters.';
    case 'invalid_recipient': return "This agent can't receive messages in this conversation.";
    case 'dm_not_found': return 'This agent conversation is no longer available.';
    case 'session_expired': return 'Sign in to Sulla Cloud to message agents.';
    case 'rate_limited': return 'Too many messages. Wait a moment and send again.';
    case 'invalid_message': return 'This message could not be sent.';
    default: return 'Not sent: Cloud did not confirm the message. Send again to retry.';
    }
  }
}

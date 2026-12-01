// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Message, ToolMessage } from '../../models/Message';

import { AgentTaskMessageLedger } from './AgentTaskMessageLedger';
import { AgentTaskTranscriptMapper } from './AgentTaskTranscriptMapper';
import type { AgentTaskTranscriptSource } from './AgentTaskTranscriptSource';
import type { AgentTaskIdentity, AgentTaskTranscriptEntry, AgentTaskTranscriptPage } from './AgentTaskTranscriptTypes';

/** The parts of ChatController the hydrator writes through; all existing public methods. */
export interface AgentTaskTranscriptTarget {
  readonly messages: { readonly value: readonly Message[] };
  mergeCanonicalHistory(canonical: readonly Message[]): void;
  updateMessage(id: Message['id'], patch: Partial<Message>): void;
  persistThread(): void;
}

/**
 * Fills a sub-agent tab's ChatController with that agent's logged conversation as native
 * typed messages, loads older pages on request, and keeps live events from duplicating
 * what the log already showed (on first open and on every reopen).
 */
export class AgentTaskTranscriptHydrator {
  /** Every loaded log entry → the page it came from (how it was requested, its first entry, the cursor before it). */
  private readonly pageOfEntry = new Map<string, { requestedWith?: string; first: string; olderCursor: string | null }>();
  /** Cursor before the oldest page read so far; walks back past entries restored from an earlier open. */
  private walkCursor: string | null | undefined;
  private loadingOlder = false;

  constructor(
    private readonly target: AgentTaskTranscriptTarget,
    readonly identity: AgentTaskIdentity,
    private readonly source: AgentTaskTranscriptSource,
    private readonly mapper = new AgentTaskTranscriptMapper(identity),
    private readonly ledger = new AgentTaskMessageLedger(),
  ) {}

  /** Reads the newest page and merges it in log order ahead of anything only seen live. */
  async hydrate(): Promise<AgentTaskTranscriptPage> {
    const page = await this.source.page({ ...this.identity });
    const current = this.target.messages.value;
    this.ledger.reset(current);
    const currentIds = new Set(current.map(message => String(message.id)));
    const pageMessages = this.pageMessages(page, true);
    const pageIds = new Set(pageMessages.map(message => String(message.id)));
    const placed = new Set<string>();
    const ordered: Message[] = [];
    // Older pages restored from an earlier open stay ahead of the newest page.
    for (const message of current) {
      if (AgentTaskTranscriptMapper.entryIdOf(String(message.id)) !== undefined && !pageIds.has(String(message.id))) {
        ordered.push(message);
        placed.add(String(message.id));
      }
    }
    for (const message of pageMessages) {
      // A copy restored from the tab's save, the same tool call already streamed live, or the
      // one live/optimistic message with the same words takes the log entry's place.
      const shown = currentIds.has(String(message.id)) ? current.find(item => item.id === message.id) : this.ledger.claim(message);
      const chosen = shown ?? message;
      if (placed.has(String(chosen.id))) continue;
      placed.add(String(chosen.id));
      ordered.push(chosen);
    }
    for (const message of ordered) this.ledger.remember(message);
    this.target.mergeCanonicalHistory(ordered);
    this.target.persistThread();
    this.rememberPage(page, undefined);
    return page;
  }

  /**
   * The page before the oldest log entry on screen. Null when the conversation start is
   * already shown; an empty array when nothing new came back (try again later).
   */
  async loadOlder(): Promise<Message[] | null> {
    if (this.loadingOlder) return [];
    const oldest = this.oldestShownEntryId();
    const origin = oldest === undefined ? undefined : this.pageOfEntry.get(oldest);
    if (oldest === undefined) return null;
    // A page trimmed from the top (the window drops old turns) is read again for its missing head.
    const rereadOwnPage = !!origin && origin.first !== oldest;
    const cursor = !origin ? this.walkCursor : rereadOwnPage ? origin.requestedWith : origin.olderCursor;
    if (cursor === undefined && !rereadOwnPage) return [];
    if (cursor === null) return null;
    this.loadingOlder = true;
    try {
      const page = await this.source.page({ ...this.identity, ...(cursor ? { before: cursor } : {}) });
      this.rememberPage(page, cursor ?? undefined);
      const cut = rereadOwnPage ? page.entries.findIndex(entry => entry.id === oldest) : -1;
      const older = cut >= 0 ? { ...page, entries: page.entries.slice(0, cut) } : page;
      // Index what is on screen now (pages may have been trimmed); word pairings stay one-to-one.
      this.ledger.reset(this.target.messages.value);
      const fresh = this.pageMessages(older, false).filter(message => !this.ledger.claim(message));
      for (const message of fresh) this.ledger.remember(message);
      if (!fresh.length && page.olderCursor === null) return null;
      return fresh;
    } finally {
      this.loadingOlder = false;
    }
  }

  /**
   * Called for every live message before it is appended. Returns true when the log already
   * put it on screen; a live status change for the same tool call is copied onto that row.
   */
  absorbLive(message: Message): boolean {
    if (this.target.messages.value.some(shown => shown.id === message.id)) return false;
    const shown = this.ledger.claim(message);
    if (!shown || shown.id === message.id) {
      this.ledger.remember(message);
      return false;
    }
    if (message.kind === 'tool' && shown.kind === 'tool' && message.status !== 'running') {
      const patch: Partial<ToolMessage> = {
        status: message.status,
        ...(message.output !== undefined ? { output: message.output } : {}),
        ...(message.error !== undefined ? { error: message.error } : {}),
      };
      this.target.updateMessage(shown.id, patch as Partial<Message>);
    }
    return true;
  }

  /** Something the tab itself added (an optimistic steering bubble) counts as shown. */
  remember(message: Message): void {
    this.ledger.remember(message);
  }

  private pageMessages(page: AgentTaskTranscriptPage, newest: boolean): Message[] {
    const entries = Array.isArray(page.entries) ? page.entries : [];
    const messages = this.mapper.map(entries, newest ? this.finalAssistantEntryId(page, entries) : undefined);
    // Notices describe the whole log; they show once, with the newest page.
    const notice = newest ? this.mapper.notice(page.notices, messages[0]?.createdAt ?? 0) : null;
    return notice ? [notice, ...messages] : messages;
  }

  private rememberPage(page: AgentTaskTranscriptPage, requestedWith: string | undefined): void {
    if (this.walkCursor === undefined || (requestedWith !== undefined && requestedWith === this.walkCursor)) this.walkCursor = page.olderCursor;
    const first = page.entries[0]?.id;
    if (first === undefined) return;
    for (const entry of page.entries) {
      if (!this.pageOfEntry.has(entry.id)) this.pageOfEntry.set(entry.id, { ...(requestedWith ? { requestedWith } : {}), first, olderCursor: page.olderCursor });
    }
  }

  /** A finished task with no recorded result still ends on its last words in Brief. */
  private finalAssistantEntryId(page: AgentTaskTranscriptPage, entries: readonly AgentTaskTranscriptEntry[]): string | undefined {
    if (page.task?.live || entries.some(entry => entry.kind === 'result')) return undefined;
    return [...entries].reverse().find(entry => entry.kind === 'assistant' && entry.text?.trim())?.id;
  }

  private oldestShownEntryId(): string | undefined {
    for (const message of this.target.messages.value) {
      const entryId = AgentTaskTranscriptMapper.entryIdOf(String(message.id));
      if (entryId !== undefined) return entryId;
    }
    return undefined;
  }
}

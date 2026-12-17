// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatPaneItem } from './chatPane';
import { MessageTimestampPolicy } from './MessageTimestampPolicy';

/** Main → chat renderer: a "Showing in pane" chip for the chat that owns the pane. */
export const CHAT_PANE_REFERENCE_CHANNEL = 'chat-pane:reference';

export type ChatPaneReferenceStatus = 'shown' | 'recorded_not_visible';

/**
 * One "Showing in pane" chip. It is stored verbatim as a transcript message of
 * the root chat (kind `pane_reference`), distinct from `inline_file_reference`
 * so inline file cards never change. One record per (thread, tool call).
 */
export interface ChatPaneReferenceRecord {
  id:         string;
  kind:       'pane_reference';
  createdAt:  number;
  /** Backend thread id of the root chat whose pane showed the item. */
  threadId:   string;
  toolCallId: string;
  item:       ChatPaneItem;
  label:      string;
  status:     ChatPaneReferenceStatus;
}

export interface CreateChatPaneReference {
  threadId:   string;
  toolCallId: string;
  item:       ChatPaneItem;
  status:     ChatPaneReferenceStatus;
  createdAt:  number;
}

const MAX_ID_LENGTH = 512;
const MAX_LABEL_LENGTH = 200;
const MAX_URL_LENGTH = 4096;
/** Title shapes that can carry a link or a token: query/userinfo characters, a URI scheme, `//`, `www.`, or `host.tld/`. */
const URL_LIKE_TITLE: readonly RegExp[] = Object.freeze([/[?=@#]/, /^[a-z][a-z0-9+.-]*:/i, /:\/\//, /^www\./i, /[\w-]+\.[a-z]{2,}\//i]);

/**
 * The one rule for an agent-supplied chip title (every non-Files kind: web page
 * and artifact). A title becomes the chip label, which is rendered and saved in
 * the ordinary transcript, so anything that looks like a URL or a query (`?`,
 * `=`, `@`, `#`), starts with a URI scheme (`data:`, `javascript:`, `blob:`,
 * `file:`, `mailto:` …) or names a host is dropped; a token pasted as the title
 * therefore never reaches the transcript. Files chips keep their Files name.
 */
export class ChatPaneChipTitlePolicy {
  /** A clean, clipped title, or undefined when it is empty or URL-like. */
  safe(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const title = value.trim();
    if (!title || URL_LIKE_TITLE.some(pattern => pattern.test(title))) return undefined;
    return this.clip(title);
  }

  clip(value: string): string {
    return value.length > MAX_LABEL_LENGTH ? `${ value.slice(0, MAX_LABEL_LENGTH - 1) }…` : value;
  }
}

/**
 * Builds and re-validates chip records. Records are rebuilt from known fields
 * only, so nothing extra (and no URL user name or password) is ever stored.
 * Every titled item goes through the same title policy, so live intake and
 * load-time hydration (`parse`) share one filter.
 */
export class ChatPaneReferenceFactory {
  constructor(
    private readonly titles = new ChatPaneChipTitlePolicy(),
    private readonly timestamps = new MessageTimestampPolicy(),
  ) {}

  messageId(threadId: string, toolCallId: string): string {
    return `pane-ref:${ threadId }:${ toolCallId }`;
  }

  create(input: CreateChatPaneReference): ChatPaneReferenceRecord {
    const createdAt = this.timestamps.isValidTimestamp(input.createdAt) ? input.createdAt : Date.now();
    return this.buildRecord(input, createdAt);
  }

  /**
   * Untrusted input (IPC payload, stored row) → a clean record, or null.
   * Never defaults historical rows lacking `createdAt` to reopen-time `Date.now()`:
   * uses `fallbackCreatedAt` when finite positive, otherwise preserves `0` sentinel.
   */
  parse(value: unknown, fallbackCreatedAt?: number): ChatPaneReferenceRecord | null {
    if (!value || typeof value !== 'object') return null;
    const raw = value as Partial<ChatPaneReferenceRecord>;
    if (raw.kind !== 'pane_reference') return null;
    try {
      const createdAt = this.timestamps.isValidTimestamp(raw.createdAt)
        ? raw.createdAt
        : (this.timestamps.isValidTimestamp(fallbackCreatedAt) ? fallbackCreatedAt : 0);
      const record = this.buildRecord({
        threadId:   raw.threadId as string,
        toolCallId: raw.toolCallId as string,
        item:       raw.item as ChatPaneItem,
        status:     raw.status as ChatPaneReferenceStatus,
        createdAt,
      }, createdAt);
      return raw.id === record.id ? record : null;
    } catch {
      return null;
    }
  }

  private buildRecord(input: CreateChatPaneReference, createdAt: number): ChatPaneReferenceRecord {
    const threadId = this.id(input.threadId);
    const toolCallId = this.id(input.toolCallId);
    if (!threadId || !toolCallId) throw new Error('A pane reference needs a thread and a tool call.');
    if (input.status !== 'shown' && input.status !== 'recorded_not_visible') throw new Error('A pane reference needs a delivery status.');
    const item = this.item(input.item);
    if (!item) throw new Error('A pane reference needs a valid pane item.');
    return {
      id:     this.messageId(threadId, toolCallId),
      kind:   'pane_reference',
      createdAt,
      threadId,
      toolCallId,
      item,
      label:  this.label(item),
      status: input.status,
    };
  }

  private item(value: unknown): ChatPaneItem | null {
    if (!value || typeof value !== 'object') return null;
    const item = value as Record<string, unknown>;
    const title = this.titles.safe(item.title);
    if (item.kind === 'file') {
      const fileId = this.id(item.fileId);
      if (!fileId || typeof item.path !== 'string' || typeof item.name !== 'string') return null;
      return { kind: 'file', fileId, path: item.path, name: item.name };
    }
    if (item.kind === 'artifact') {
      const artifactId = this.id(item.artifactId);
      if (!artifactId) return null;
      return { kind: 'artifact', artifactId, ...(title ? { title } : {}) };
    }
    if (item.kind === 'url') {
      const url = this.url(item.url);
      if (!url) return null;
      return { kind: 'url', url, ...(title ? { title } : {}) };
    }
    return null;
  }

  private url(value: unknown): string | null {
    if (typeof value !== 'string' || !value || value.length > MAX_URL_LENGTH) return null;
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    // Chips are stored in the ordinary transcript, so they keep only origin + path:
    // no user name, password, query string or fragment, any of which can carry a
    // token. A chip therefore reopens the page without its query.
    return `${ parsed.origin }${ parsed.pathname }`;
  }

  private label(item: ChatPaneItem): string {
    if (item.kind === 'file') return this.clip(item.name || item.path.slice(item.path.lastIndexOf('/') + 1) || 'File');
    if (item.kind === 'artifact') return this.clip(item.title || 'Artifact');
    if (item.title) return this.clip(item.title);
    if (item.kind === 'url') {
      const url = new URL(item.url);
      // Never the query string or fragment: they can carry tokens.
      return this.clip(`${ url.host }${ url.pathname === '/' ? '' : url.pathname }`);
    }
    return this.clip('Agent browser');
  }

  private clip(value: string): string {
    return this.titles.clip(value);
  }

  private id(value: unknown): string {
    return typeof value === 'string' && value.trim() && value.length <= MAX_ID_LENGTH ? value.trim() : '';
  }
}

/**
 * Re-validates chips that come back from storage (database rows, the renderer's
 * localStorage cache, older history pages) through the same factory the live
 * IPC intake uses. Chips saved by older builds may still hold a full URL or a
 * URL-like title; they are rebuilt clean here, and any that no longer parse are
 * dropped, so nothing unsanitized is ever rendered or clicked.
 */
export class ChatPaneReferenceHydrator {
  constructor(private readonly references = new ChatPaneReferenceFactory()) {}

  /** A clean chip for a stored `pane_reference` message, or null if it does not parse. */
  chip(value: unknown, fallbackCreatedAt?: number): ChatPaneReferenceRecord | null {
    return this.references.parse(value, fallbackCreatedAt);
  }

  /** Every non-chip message unchanged; every chip rebuilt clean or dropped. */
  messages<T>(messages: readonly T[], fallbackCreatedAt?: (message: T, index: number) => number | undefined): T[] {
    const out: T[] = [];
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index];
      if (!this.isChip(message)) {
        out.push(message);
        continue;
      }
      const chip = this.chip(message, fallbackCreatedAt?.(message, index));
      if (chip) out.push(chip as unknown as T);
    }
    return out;
  }

  /** The same thread state with its transcript's chips re-validated (null/other shapes pass through). */
  threadState<S>(state: S): S {
    const thread = (state as { thread?: { messages?: unknown } } | null | undefined)?.thread;
    if (!thread || !Array.isArray(thread.messages)) return state;
    return { ...state, thread: { ...thread, messages: this.messages(thread.messages) } } as S;
  }

  private isChip(message: unknown): boolean {
    return !!message && typeof message === 'object' && (message as { kind?: unknown }).kind === 'pane_reference';
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatPaneItem } from './chatPane';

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

/**
 * Builds and re-validates chip records. Records are rebuilt from known fields
 * only, so nothing extra (and no URL user name or password) is ever stored.
 */
export class ChatPaneReferenceFactory {
  messageId(threadId: string, toolCallId: string): string {
    return `pane-ref:${ threadId }:${ toolCallId }`;
  }

  create(input: CreateChatPaneReference): ChatPaneReferenceRecord {
    const threadId = this.id(input.threadId);
    const toolCallId = this.id(input.toolCallId);
    if (!threadId || !toolCallId) throw new Error('A pane reference needs a thread and a tool call.');
    if (input.status !== 'shown' && input.status !== 'recorded_not_visible') throw new Error('A pane reference needs a delivery status.');
    const item = this.item(input.item);
    if (!item) throw new Error('A pane reference needs a valid pane item.');
    const createdAt = Number.isFinite(input.createdAt) ? input.createdAt : Date.now();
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

  /** Untrusted input (IPC payload, stored row) → a clean record, or null. */
  parse(value: unknown): ChatPaneReferenceRecord | null {
    if (!value || typeof value !== 'object') return null;
    const raw = value as Partial<ChatPaneReferenceRecord>;
    if (raw.kind !== 'pane_reference') return null;
    try {
      const record = this.create({
        threadId:   raw.threadId as string,
        toolCallId: raw.toolCallId as string,
        item:       raw.item as ChatPaneItem,
        status:     raw.status as ChatPaneReferenceStatus,
        createdAt:  typeof raw.createdAt === 'number' ? raw.createdAt : Number.NaN,
      });
      return raw.id === record.id ? record : null;
    } catch {
      return null;
    }
  }

  private item(value: unknown): ChatPaneItem | null {
    if (!value || typeof value !== 'object') return null;
    const item = value as Record<string, unknown>;
    const title = this.title(item.title);
    const urlTitle = this.urlTitle(item.title);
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
      return { kind: 'url', url, ...(urlTitle ? { title: urlTitle } : {}) };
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
    const url = new URL(item.url);
    // Never the query string or fragment: they can carry tokens.
    return this.clip(`${ url.host }${ url.pathname === '/' ? '' : url.pathname }`);
  }

  private title(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? this.clip(value.trim()) : undefined;
  }

  /**
   * A web page title is agent input that becomes the chip label. Anything that
   * looks like a URL or a query (`?`, `=`, `@`, `#`) is dropped, so a token
   * pasted as the title never reaches the transcript; the label then falls
   * back to host + path.
   */
  private urlTitle(value: unknown): string | undefined {
    const title = this.title(value);
    if (!title) return undefined;
    if (/[?=@#]/.test(title) || /:\/\//.test(title) || /^www\./i.test(title) || /[\w-]+\.[a-z]{2,}\//i.test(title)) return undefined;
    return title;
  }

  private clip(value: string): string {
    return value.length > MAX_LABEL_LENGTH ? `${ value.slice(0, MAX_LABEL_LENGTH - 1) }…` : value;
  }

  private id(value: unknown): string {
    return typeof value === 'string' && value.trim() && value.length <= MAX_ID_LENGTH ? value.trim() : '';
  }
}

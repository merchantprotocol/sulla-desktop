// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import { ChatPaneUrlPolicy } from './ChatPaneUrlPolicy';

import { CHAT_PANE_SHOW_CHANNEL } from '@pkg/shared/chatPane';
import type { ChatPaneItem, ChatPaneShowEvent } from '@pkg/shared/chatPane';

import type {
  ChatPaneRejection,
  ChatPaneShowPort,
  ChatPaneShowRequest,
  ChatPaneShowResult,
} from './ChatPaneContracts';
import type { RootChatResolver } from './RootChatResolver';
import type { VisibleChat, VisibleChatLocator } from './VisibleChatLocator';

export interface ChatPaneRouterLogger { log(message: string): void }

export interface ChatPaneRouterOptions {
  /** Identical requests for the same chat inside this window produce one event. */
  dedupeWindowMs?:  number;
  now?:             () => number;
  createRequestId?: () => string;
  logger?:          ChatPaneRouterLogger;
  urls?:            ChatPaneUrlPolicy;
}

interface RecentDelivery { result: Exclude<ChatPaneShowResult, ChatPaneRejection>; expiresAt: number }

const MAX_ID_LENGTH = 512;
const MAX_TITLE_LENGTH = 200;

/**
 * Delivers pane requests to the chat that owns them. The receiving chat comes
 * from the trusted caller thread and its persisted ancestry; delivery is a
 * single `chat-pane:show` send to the renderer(s) already showing that chat.
 * This path never focuses, shows or activates a window or tab, never opens a
 * Files tab, and opens nothing at all when the chat isn't on screen.
 */
export class ChatPaneRouter implements ChatPaneShowPort {
  private readonly recent = new Map<string, RecentDelivery>();
  private readonly dedupeWindowMs:  number;
  private readonly now:             () => number;
  private readonly createRequestId: () => string;
  private readonly logger:          ChatPaneRouterLogger;
  private readonly urls:            ChatPaneUrlPolicy;

  constructor(
    private readonly roots: RootChatResolver,
    private readonly locator: VisibleChatLocator,
    options: ChatPaneRouterOptions = {},
  ) {
    this.dedupeWindowMs = options.dedupeWindowMs ?? 2_000;
    this.now = options.now ?? Date.now;
    this.createRequestId = options.createRequestId ?? randomUUID;
    this.logger = options.logger ?? { log: message => console.log(message) };
    this.urls = options.urls ?? new ChatPaneUrlPolicy();
  }

  async show(request: ChatPaneShowRequest): Promise<ChatPaneShowResult> {
    const callerThreadId = typeof request.callerThreadId === 'string' ? request.callerThreadId.trim() : '';
    if (!callerThreadId) return this.reject('no-thread', 'Showing something in the pane needs a chat thread.');
    const invalid = this.invalidItem(request.item);
    if (invalid) return invalid;

    const chain = request.scope === 'own-thread' ? [callerThreadId] : await this.roots.ancestry(callerThreadId);
    const visible = await this.locator.locateFirst(chain);
    const targetThreadId = visible?.threadId ?? chain[chain.length - 1] ?? callerThreadId;

    let item = request.item;
    if (request.authorize) {
      const authorization = await request.authorize(targetThreadId);
      if ('status' in authorization) {
        this.logger.log(`[chat-pane] rejected kind=${ item.kind } reason=${ authorization.reason }`);
        return authorization;
      }
      if (authorization.item) {
        const replaced = this.invalidItem(authorization.item);
        if (replaced) return replaced;
        item = authorization.item;
      }
    }

    // Everything from here to the send is synchronous, so two concurrent
    // identical requests cannot both pass the dedupe check.
    const key = JSON.stringify([targetThreadId, this.itemKey(item)]);
    const now = this.now();
    this.prune(now);
    const previous = this.recent.get(key);
    if (previous) return { ...previous.result, deduplicated: true };

    const result = this.deliver(targetThreadId, visible, item, request.toolCallId);
    this.recent.set(key, { result, expiresAt: now + this.dedupeWindowMs });
    this.logger.log(`[chat-pane] ${ result.status } kind=${ item.kind } thread=${ targetThreadId } caller=${ callerThreadId }${ item.kind === 'url' ? ` origin=${ this.urls.redact(item.url) }` : '' }`);
    return result;
  }

  private deliver(threadId: string, visible: VisibleChat | null, item: ChatPaneItem, toolCallId?: string): Exclude<ChatPaneShowResult, ChatPaneRejection> {
    const requestId = this.createRequestId();
    if (!visible) return { status: 'recorded_not_visible', requestId, threadId, deduplicated: false };

    const event: ChatPaneShowEvent = {
      requestId,
      threadId,
      item,
      origin:  'agent',
      ...(toolCallId ? { toolCallId } : {}),
      shownAt: new Date(this.now()).toISOString(),
    };
    const tabIds: string[] = [];
    for (const host of visible.hosts) {
      try {
        if (host.contents.isDestroyed()) continue;
        host.contents.send(CHAT_PANE_SHOW_CHANNEL, event);
        tabIds.push(host.tabId);
      } catch { /* A renderer that went away mid-send just doesn't receive it. */ }
    }
    if (tabIds.length === 0) return { status: 'recorded_not_visible', requestId, threadId, deduplicated: false };
    return { status: 'shown', requestId, threadId, tabIds, deduplicated: false };
  }

  private invalidItem(item: ChatPaneItem | undefined): ChatPaneRejection | null {
    if (!item || typeof item !== 'object') return this.reject('invalid-item', 'Nothing to show.');
    if (item.kind === 'url') {
      const verdict = this.urls.validate(item.url);
      if (!verdict.ok) return this.reject('invalid-url', verdict.message);
      return this.invalidTitle(item.title);
    }
    if (item.kind === 'artifact') {
      if (!this.isId(item.artifactId)) return this.reject('invalid-item', 'artifactId is missing or too long.');
      return this.invalidTitle(item.title);
    }
    if (item.kind === 'file') {
      if (!this.isId(item.fileId) || typeof item.path !== 'string' || typeof item.name !== 'string') {
        return this.reject('invalid-item', 'A pane file needs a Files id, path and name.');
      }
      return null;
    }
    return this.reject('invalid-item', 'Unknown pane item kind.');
  }

  private invalidTitle(title: unknown): ChatPaneRejection | null {
    if (title === undefined) return null;
    if (typeof title !== 'string' || title.length > MAX_TITLE_LENGTH) return this.reject('invalid-item', `title must be text up to ${ MAX_TITLE_LENGTH } characters.`);
    return null;
  }

  private isId(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_ID_LENGTH;
  }

  private itemKey(item: ChatPaneItem): string {
    if (item.kind === 'file') return `file:${ item.fileId }`;
    if (item.kind === 'artifact') return `artifact:${ item.artifactId }`;
    return `url:${ item.url }`;
  }

  private prune(now: number): void {
    for (const [key, entry] of this.recent) if (entry.expiresAt <= now) this.recent.delete(key);
  }

  private reject(reason: ChatPaneRejection['reason'], message: string): ChatPaneRejection {
    return { status: 'rejected', reason, message };
  }
}

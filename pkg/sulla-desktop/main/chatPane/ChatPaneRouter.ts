// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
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
  now?:             () => number;
  createRequestId?: () => string;
  logger?:          ChatPaneRouterLogger;
  urls?:            ChatPaneUrlPolicy;
  /** Hard cap on requests tracked for coalescing; beyond it requests simply aren't coalesced. */
  maxInFlight?:     number;
}

type DeliveryResult = Exclude<ChatPaneShowResult, ChatPaneRejection>;
type Target = { threadId: string; visible: VisibleChat | null } | ChatPaneRejection;

const MAX_ID_LENGTH = 512;
const MAX_TITLE_LENGTH = 200;

/**
 * Delivers pane requests to the chat that owns them. The receiving chat comes
 * from the trusted caller thread and its persisted ancestry: the caller's own
 * chat if it is open, otherwise only its proven root chat. Delivery is a single
 * `chat-pane:show` send to the renderer(s) already showing that chat.
 * This path never focuses, shows or activates a window or tab, never opens a
 * Files tab, and opens nothing at all when the chat isn't on screen.
 *
 * Identical requests that are in flight at the same time share one delivery.
 * Completed results are never cached, so a re-show after it finishes (for
 * example after the human closed the pane, or once the root chat opened)
 * always produces a new event.
 */
export class ChatPaneRouter implements ChatPaneShowPort {
  private readonly inFlight = new Map<string, Promise<ChatPaneShowResult>>();
  private readonly now:             () => number;
  private readonly createRequestId: () => string;
  private readonly logger:          ChatPaneRouterLogger;
  private readonly urls:            ChatPaneUrlPolicy;
  private readonly maxInFlight:     number;

  constructor(
    private readonly roots: RootChatResolver,
    private readonly locator: VisibleChatLocator,
    options: ChatPaneRouterOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.createRequestId = options.createRequestId ?? randomUUID;
    this.logger = options.logger ?? { log: message => console.log(message) };
    this.urls = options.urls ?? new ChatPaneUrlPolicy();
    this.maxInFlight = options.maxInFlight ?? 256;
  }

  /** Number of requests currently being coalesced; completed requests are not retained. */
  get inFlightCount(): number {
    return this.inFlight.size;
  }

  async show(request: ChatPaneShowRequest): Promise<ChatPaneShowResult> {
    const callerThreadId = typeof request.callerThreadId === 'string' ? request.callerThreadId.trim() : '';
    if (!callerThreadId) return this.reject('no-thread', 'Showing something in the pane needs a chat thread.');
    const invalid = this.invalidItem(request.item);
    if (invalid) return invalid;

    const key = JSON.stringify([callerThreadId, request.scope, this.itemKey(request.item), Boolean(request.reopenIfClosed)]);
    const pending = this.inFlight.get(key);
    if (pending) {
      const shared = await pending;
      return 'requestId' in shared ? { ...shared, deduplicated: true } : shared;
    }
    const run = this.route(callerThreadId, request);
    if (this.inFlight.size >= this.maxInFlight) return run;
    this.inFlight.set(key, run);
    try {
      return await run;
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async route(callerThreadId: string, request: ChatPaneShowRequest): Promise<ChatPaneShowResult> {
    const target = await this.resolveTarget(callerThreadId, request.scope);
    if ('status' in target) return target;

    let item = request.item;
    if (request.authorize) {
      const authorization = await request.authorize(target.threadId);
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

    const result = this.deliver(target.threadId, target.visible, item, request.toolCallId, request.reopenIfClosed);
    this.logger.log(`[chat-pane] ${ result.status } kind=${ item.kind } thread=${ target.threadId } caller=${ callerThreadId }${ item.kind === 'url' ? ` origin=${ this.urls.redact(item.url) }` : '' }`);
    return result;
  }

  /**
   * The caller's own chat when it is open; otherwise (ancestry scope only) the
   * proven root chat. Never a chat in between, and never a guess when the
   * ancestry or the tab lookup can't be read.
   */
  private async resolveTarget(callerThreadId: string, scope: ChatPaneShowRequest['scope']): Promise<Target> {
    const own = await this.locator.locate(callerThreadId);
    if (own.status === 'lookup-failed') return this.unresolved(callerThreadId, 'tab-lookup-failed');
    if (own.status === 'visible') return { threadId: callerThreadId, visible: own.chat };
    if (scope === 'own-thread') return { threadId: callerThreadId, visible: null };

    const root = await this.roots.resolve(callerThreadId);
    if (!root.ok) return this.unresolved(callerThreadId, root.reason);
    if (root.rootThreadId === callerThreadId) return { threadId: callerThreadId, visible: null };
    const located = await this.locator.locate(root.rootThreadId);
    if (located.status === 'lookup-failed') return this.unresolved(callerThreadId, 'tab-lookup-failed');
    return { threadId: root.rootThreadId, visible: located.status === 'visible' ? located.chat : null };
  }

  /** Fail closed: nothing is sent, and the log names the cause (thread ids only, no item content). */
  private unresolved(callerThreadId: string, cause: string): ChatPaneRejection {
    this.logger.log(`[chat-pane] rejected reason=target-unresolved cause=${ cause } caller=${ callerThreadId }`);
    return this.reject('target-unresolved', 'Could not prove which chat this belongs to, so nothing was shown.');
  }

  private deliver(threadId: string, visible: VisibleChat | null, item: ChatPaneItem, toolCallId?: string, reopenIfClosed?: boolean): DeliveryResult {
    const requestId = this.createRequestId();
    if (!visible) return { status: 'recorded_not_visible', requestId, threadId, deduplicated: false };

    const event: ChatPaneShowEvent = {
      requestId,
      threadId,
      item,
      origin:  'agent',
      ...(toolCallId ? { toolCallId } : {}),
      ...(reopenIfClosed ? { reopenIfClosed: true } : {}),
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
    if (item.kind === 'url') return `url:${ item.url }`;
    return `inline-browser:${ item.sessionId }`;
  }

  private reject(reason: ChatPaneRejection['reason'], message: string): ChatPaneRejection {
    return { status: 'rejected', reason, message };
  }
}

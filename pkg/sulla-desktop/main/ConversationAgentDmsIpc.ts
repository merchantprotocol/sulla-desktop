// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentDmCloudError } from './cloud/AgentDmCloudError';
import type { ConversationAgentDmsCloudClient } from './cloud/ConversationAgentDmsCloudClient';
import { AgentDmScopeParser, type AgentDmParticipant } from '../shared/conversationServerA2a';
import {
  ConversationAgentDmIdRule,
  type ConversationAgentDmEntry,
  type ConversationAgentDmFailure,
  type ConversationAgentDmListOutcome,
  type ConversationAgentDmMessagesOutcome,
} from '../shared/conversationAgentDmViewContract';
import type { IpcController, IpcRegistrar } from './ipc/IpcController';

type AgentDmReader = Pick<ConversationAgentDmsCloudClient, 'listDms' | 'dmMessages'>;

/**
 * Reads the signed-in session's agent DMs for the Conversations screen. Cloud decides which DMs the
 * session may see; nothing here accepts an org or server id, so a renderer cannot widen the listing.
 */
export class ConversationAgentDmViewService {
  private static readonly PAGE_SIZE = 100;

  constructor(
    private readonly cloud: AgentDmReader,
    private readonly scopes: AgentDmScopeParser = new AgentDmScopeParser(),
    private readonly dmIds: ConversationAgentDmIdRule = new ConversationAgentDmIdRule(),
  ) {}

  async list(): Promise<ConversationAgentDmListOutcome> {
    try {
      const seen = new Set<string>();
      const dms: ConversationAgentDmEntry[] = [];
      for (const summary of await this.cloud.listDms()) {
        const scope = this.scopes.fromRecord(summary);
        if (!scope || seen.has(summary.dmId)) continue;
        seen.add(summary.dmId);
        dms.push({ dmId: summary.dmId, ...scope, agents: summary.agents.filter(agent => this.isParticipant(agent)), latestSeq: summary.latestSeq });
      }
      return { ok: true, dms };
    } catch (error) {
      return { ok: false, reason: this.failure(error) };
    }
  }

  async messages(dmId: unknown, after: unknown): Promise<ConversationAgentDmMessagesOutcome> {
    if (!this.dmIds.accepts(dmId)) return { ok: false, reason: 'invalid' };
    const cursor = typeof after === 'number' && Number.isInteger(after) && after >= 0 ? after : undefined;
    try {
      const page = await this.cloud.dmMessages(dmId, { ...(cursor === undefined ? {} : { after: cursor }), limit: ConversationAgentDmViewService.PAGE_SIZE });
      return { ok: true, dmId, messages: page.messages, hasMore: page.hasMore, latestSeq: page.latestSeq };
    } catch (error) {
      return { ok: false, reason: this.failure(error) };
    }
  }

  private failure(error: unknown): ConversationAgentDmFailure {
    if (!(error instanceof AgentDmCloudError)) return 'unavailable';
    if (error.code === 'session_expired') return 'signed_out';
    if (error.httpStatus === 404 || error.httpStatus === 403) return 'gone';
    return 'unavailable';
  }

  private isParticipant(value: unknown): value is AgentDmParticipant {
    if (!value || typeof value !== 'object') return false;
    const agent = value as Record<string, unknown>;
    return typeof agent.registrationId === 'string' && !!agent.registrationId;
  }
}

type DmChangedSubscriber = (listener: (dmId: string) => void) => () => void;
type RendererBroadcast = (channel: string, payload: unknown) => void;

/**
 * Renderer bridge for read-only agent DMs: the listing, one DM's messages, and the `agent-dms` live
 * nudge forwarded as `conversation-agent-dms:changed`. Only a dmId and a seq cursor cross from the renderer.
 */
export class ConversationAgentDmsIpcController implements IpcController {
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly ipc: IpcRegistrar,
    private readonly service: Pick<ConversationAgentDmViewService, 'list' | 'messages'>,
    private readonly onDmChanged: DmChangedSubscriber,
    private readonly broadcast: RendererBroadcast,
  ) {}

  register(): void {
    // Any renderer argument (an org id, a scope) is ignored: Cloud scopes the list to the session.
    this.ipc.handle('conversation-agent-dms:list', () => this.service.list());
    this.ipc.handle('conversation-agent-dms:messages', (_event, input: unknown) => {
      const value = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      return this.service.messages(value.dmId, value.after);
    });
    this.unsubscribe?.();
    this.unsubscribe = this.onDmChanged(dmId => this.broadcast('conversation-agent-dms:changed', { dmId }));
  }
}

/** Subscribes to the `agent-dms` live bridge lazily, so registering IPC never loads the Cloud socket module. */
export class ConversationAgentDmLiveSubscription {
  subscribe(listener: (dmId: string) => void): () => void {
    let stopped = false;
    let off: (() => void) | null = null;
    void import('./cloud/liveEventsClient')
      .then(({ conversationAgentDmLiveEventBridge }) => { if (!stopped) off = conversationAgentDmLiveEventBridge.onDmChanged(listener) })
      .catch(() => undefined);
    return () => { stopped = true; off?.() };
  }
}

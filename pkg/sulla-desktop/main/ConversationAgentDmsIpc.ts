// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentDmCloudError } from './cloud/AgentDmCloudError';
import type { ConversationAgentDmsCloudClient } from './cloud/ConversationAgentDmsCloudClient';
import { AgentDmScopeParser, type AgentDmHumanMessagePostRequest, type AgentDmParticipant } from '../shared/conversationServerA2a';
import {
  ConversationAgentDmIdRule,
  ConversationAgentDmHumanMessageRequestRule,
  ConversationAgentDmPaging,
  type ConversationAgentDmEntry,
  type ConversationAgentDmFailure,
  type ConversationAgentDmHumanMessageRequest,
  type ConversationAgentDmListOutcome,
  type ConversationAgentDmMessagesOutcome,
  type ConversationAgentDmSendOutcome,
} from '../shared/conversationAgentDmViewContract';
import type { IpcController, IpcRegistrar } from './ipc/IpcController';

type AgentDmReader = Pick<ConversationAgentDmsCloudClient, 'listDms' | 'dmMessages' | 'postHumanMessage'>;
type DeviceIdReader = () => Promise<string>;

/**
 * Reads and posts the signed-in session's agent DMs for the Conversations screen. Cloud decides which
 * DMs the session may see and whether it may post; a renderer cannot supply an owner identity.
 */
export class ConversationAgentDmViewService {
  constructor(
    private readonly cloud: AgentDmReader,
    private readonly scopes: AgentDmScopeParser = new AgentDmScopeParser(),
    private readonly dmIds: ConversationAgentDmIdRule = new ConversationAgentDmIdRule(),
    private readonly sendRequests: ConversationAgentDmHumanMessageRequestRule = new ConversationAgentDmHumanMessageRequestRule(),
    private readonly deviceId: DeviceIdReader = async() => '',
  ) {}

  async list(): Promise<ConversationAgentDmListOutcome> {
    try {
      const summaries = await this.cloud.listDms();
      const localDeviceId = await this.deviceId().catch(() => '');
      const seen = new Set<string>();
      const dms: ConversationAgentDmEntry[] = [];
      for (const summary of summaries) {
        const scope = this.scopes.fromRecord(summary);
        if (!scope || seen.has(summary.dmId)) continue;
        seen.add(summary.dmId);
        const agents = summary.agents.filter(agent => this.isParticipant(agent));
        dms.push({
          dmId: summary.dmId,
          ...scope,
          agents,
          localRegistrationIds: agents.filter(agent => localDeviceId && agent.deviceId === localDeviceId).map(agent => agent.registrationId),
          latestSeq: summary.latestSeq,
        });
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
      const page = await this.cloud.dmMessages(dmId, { ...(cursor === undefined ? {} : { after: cursor }), limit: ConversationAgentDmPaging.PAGE_SIZE });
      return { ok: true, dmId, messages: page.messages, hasMore: page.hasMore, latestSeq: page.latestSeq };
    } catch (error) {
      return { ok: false, reason: this.failure(error) };
    }
  }

  async sendHumanMessage(value: unknown): Promise<ConversationAgentDmSendOutcome> {
    const request = this.sendRequests.parse(value);
    if (!request) return { ok: false, code: 'invalid_message', retriable: false };
    try {
      const { dmId, ...message } = request;
      const cloudRequest: AgentDmHumanMessagePostRequest = message;
      return await this.cloud.postHumanMessage(dmId, cloudRequest);
    } catch {
      return { ok: false, code: 'cloud_unreachable', retriable: true, outcome: 'unknown', clientMessageId: request.clientMessageId };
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
 * Renderer bridge for agent DMs: session-scoped listing, message reads and human sends, plus the
 * `agent-dms` live nudge. Human send payloads have no owner identity; Cloud derives it from auth.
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
    this.ipc.handle('conversation-agent-dms:send', (_event, input: unknown) => this.service.sendHumanMessage(input));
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

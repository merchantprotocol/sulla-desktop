// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { cloudRequest } from './cloud/cloudFetch';
import { A2A_DEVICE_HEADER } from '../shared/conversationServerA2a';
import type {
  A2aErrorCode,
  A2aPostRequest,
  A2aPostResult,
  AgentRegistration,
  ChannelAgent,
  ConversationA2aMessage,
} from '../shared/conversationServerA2a';

export type ConversationServerNotificationLevel = 'all' | 'mentions' | 'nothing';
type CloudRequester = typeof cloudRequest;
type DeviceIdReader = () => Promise<string>;
type Delay = (milliseconds: number) => Promise<void>;

export type ConversationServerSummary = ConversationServerDto;
export type CreateConversationServerInput = { name: string; visibility: 'public' } | { name: string; visibility: 'organization'; orgId: string };
export type ConversationChannelSummary = ConversationChannelDto;
type ConversationServerDto = { id: string; name: string; visibility: 'public' | 'organization'; orgId?: string; ownerUserId: string; notificationDefault: ConversationServerNotificationLevel };
type ConversationChannelDto = { id: string; serverId: string; name: string; kind: 'text' | 'a2a' | 'announcement'; private: boolean; memberUserIds?: string[] };
export type ConversationChannelMessage = { id: string; seq: number; authorUserId: string; authorAgentId?: string | null; kind: string; body: string; createdAt: string };
type ConversationServerMemberDto = { userId: string; role: string };

/** The Cloud contract omits the id from its error union; sender tools need it to let a caller retry safely. */
export type ConversationA2aPostResult = A2aPostResult | (Extract<A2aPostResult, { ok: false }> & { clientMessageId: string });

export class A2aCloudError extends Error {
  constructor(
    public readonly code: A2aErrorCode,
    public readonly httpStatus?: number,
    public readonly maxHops?: number,
    public readonly retriable = false,
  ) {
    super(code);
    this.name = 'A2aCloudError';
  }
}

/** Reads server/channel contracts over the brokered Cloud request path; credentials never leave cloudRequest. */
export class ConversationServersCloudClient {
  constructor(
    private readonly cloud: CloudRequester = (...args) => new LazyCloudRequester().request(...args),
    private readonly deviceId: DeviceIdReader = async() => (await import('./deviceIdentity')).getDesktopDeviceId(),
    private readonly delay: Delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  ) {}

  async list(orgId?: string): Promise<ConversationServerDto[]> {
    const query = orgId ? `?orgId=${encodeURIComponent(orgId)}` : '';
    const body = await this.request('GET', `/conversation-servers${query}`);
    return Array.isArray(body.servers) ? body.servers as ConversationServerDto[] : [];
  }

  create(input: CreateConversationServerInput): Promise<Record<string, unknown>> {
    const name = input.name.trim();
    if (!name || name.length > 100) throw new Error('Server name must be between 1 and 100 characters');
    if (input.visibility === 'organization' && !input.orgId.trim()) throw new Error('Select an organization');
    const body = input.visibility === 'organization'
      ? { name, visibility: input.visibility, orgId: input.orgId }
      : { name, visibility: input.visibility };
    return this.request('POST', '/conversation-servers', body);
  }

  async channels(serverId: string): Promise<ConversationChannelDto[]> {
    const body = await this.request('GET', `/conversation-servers/${encodeURIComponent(serverId)}/channels`);
    return Array.isArray(body.channels) ? body.channels as ConversationChannelDto[] : [];
  }

  async members(serverId: string): Promise<ConversationServerMemberDto[]> {
    const body = await this.request('GET', `/conversation-servers/${encodeURIComponent(serverId)}/members`);
    return Array.isArray(body.members) ? body.members as ConversationServerMemberDto[] : [];
  }

  async channelPreference(serverId: string, channelId: string): Promise<{ level: ConversationServerNotificationLevel; preference: ConversationServerNotificationLevel | null; channelOverride: ConversationServerNotificationLevel | null; serverDefault: ConversationServerNotificationLevel }> {
    const result = await this.request('GET', `/conversation-servers/${encodeURIComponent(serverId)}/channels/${encodeURIComponent(channelId)}/notification-preference`);
    return result as unknown as { level: ConversationServerNotificationLevel; preference: ConversationServerNotificationLevel | null; channelOverride: ConversationServerNotificationLevel | null; serverDefault: ConversationServerNotificationLevel };
  }

  setServerDefault(serverId: string, level: ConversationServerNotificationLevel): Promise<Record<string, unknown>> {
    return this.request('PATCH', `/conversation-servers/${encodeURIComponent(serverId)}/notification-default`, { level });
  }

  setChannelPreference(serverId: string, channelId: string, level: ConversationServerNotificationLevel | null): Promise<Record<string, unknown>> {
    return this.request('PUT', `/conversation-servers/${encodeURIComponent(serverId)}/channels/${encodeURIComponent(channelId)}/notification-preference`, { level });
  }

  setChannelOverride(serverId: string, channelId: string, level: ConversationServerNotificationLevel | null): Promise<Record<string, unknown>> {
    return this.request('PATCH', `/conversation-servers/${encodeURIComponent(serverId)}/channels/${encodeURIComponent(channelId)}/notification-override`, { level });
  }

  async messages(
    serverId: string,
    channelId: string,
    before?: number,
    after?: number,
    options: { includeReplies?: boolean } = {},
  ): Promise<{ messages: ConversationChannelMessage[]; nextBefore?: number | null; latestSeq?: number }> {
    const query = new URLSearchParams({ limit: '50' });
    if (before !== undefined) query.set('before', String(before));
    if (after !== undefined) query.set('after', String(after));
    if (options.includeReplies) query.set('includeReplies', '1');
    const result = await this.request('GET', `/conversation-servers/${encodeURIComponent(serverId)}/channels/${encodeURIComponent(channelId)}/messages?${query}`);
    return { ...result, messages: Array.isArray(result.messages) ? result.messages as ConversationChannelMessage[] : [] };
  }

  /** Registers one local agent for an org. Cloud upserts on (user, org, device, localAgentId). */
  async registerAgent(orgId: string, localAgentId: string, displayName: string): Promise<AgentRegistration> {
    const body = await this.a2aRequest('PUT', '/conversation-servers/agent-registrations', { orgId, localAgentId, displayName });
    return body.registration as AgentRegistration;
  }

  async archiveAgent(registrationId: string): Promise<void> {
    await this.a2aRequest('DELETE', `/conversation-servers/agent-registrations/${encodeURIComponent(registrationId)}`);
  }

  async listChannelAgents(serverId: string, channelId: string): Promise<ChannelAgent[]> {
    const body = await this.a2aRequest('GET', `/conversation-servers/${encodeURIComponent(serverId)}/channels/${encodeURIComponent(channelId)}/agents`);
    return Array.isArray(body.agents) ? body.agents as ChannelAgent[] : [];
  }

  /** Posts once with the caller's idempotency key; retrying reuses the same immutable request body. */
  async postA2a(request: A2aPostRequest): Promise<ConversationA2aPostResult> {
    const path = request.threadRootId
      ? `/conversation-servers/${encodeURIComponent(request.serverId)}/channels/${encodeURIComponent(request.channelId)}/messages/${encodeURIComponent(request.threadRootId)}/thread`
      : `/conversation-servers/${encodeURIComponent(request.serverId)}/channels/${encodeURIComponent(request.channelId)}/messages`;
    const body = {
      kind: 'a2a',
      body: request.body,
      agentId: request.senderAgentId,
      recipientAgentId: request.recipientAgentId,
      clientMessageId: request.clientMessageId,
    };
    const retryDelays = [150, 300];

    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        const response = await this.requestRaw('POST', path, body);
        if (response.ok) {
          const payload = await this.readObject(response);
          if (!payload.message || typeof payload.message !== 'object') return { ok: false, code: 'unknown', httpStatus: response.status, retriable: false };
          return { ok: true, message: payload.message as ConversationA2aMessage, replayed: payload.replayed === true };
        }

        const failure = await this.mapHttpError(response);
        if (failure.code === 'cloud_unreachable' && attempt < retryDelays.length) {
          await this.delay(retryDelays[attempt]);
          continue;
        }
        const mappedFailure = this.postFailure(failure);
        return failure.code === 'cloud_unreachable'
          ? { ...mappedFailure, clientMessageId: request.clientMessageId }
          : mappedFailure;
      } catch {
        if (attempt < retryDelays.length) {
          await this.delay(retryDelays[attempt]);
          continue;
        }
        return {
          ok: false,
          code: 'cloud_unreachable',
          retriable: true,
          clientMessageId: request.clientMessageId,
        };
      }
    }

    return { ok: false, code: 'cloud_unreachable', retriable: true, clientMessageId: request.clientMessageId };
  }

  /** Existing human text send stays body-compatible with the established route. */
  sendMessage(serverId: string, channelId: string, body: string): Promise<Record<string, unknown>> {
    const text = body.trim();
    if (!text || text.length > 4000) throw new Error('Message must be between 1 and 4000 characters');
    return this.request('POST', `/conversation-servers/${encodeURIComponent(serverId)}/channels/${encodeURIComponent(channelId)}/messages`, { body: text, kind: 'text' });
  }

  markRead(serverId: string, channelId: string, seq: number): Promise<Record<string, unknown>> {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('Invalid read cursor');
    return this.request('POST', `/conversation-servers/${encodeURIComponent(serverId)}/channels/${encodeURIComponent(channelId)}/read`, { seq });
  }

  unread(serverId: string): Promise<Record<string, unknown>> {
    return this.request('GET', `/conversation-servers/${encodeURIComponent(serverId)}/unread`);
  }

  private async request(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<Record<string, unknown>> {
    const response = await this.requestRaw(method, path, body);
    if (!response.ok) throw new Error(`Conversation servers unavailable (${response.status})`);
    return response.json() as Promise<Record<string, unknown>>;
  }

  private async a2aRequest(method: 'GET' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<Record<string, unknown>> {
    try {
      const response = await this.requestRaw(method, path, body);
      if (!response.ok) throw await this.mapHttpError(response);
      return await this.readObject(response);
    } catch (error) {
      if (error instanceof A2aCloudError) throw error;
      throw new A2aCloudError('cloud_unreachable', undefined, undefined, true);
    }
  }

  private async requestRaw(method: string, path: string, body?: unknown): Promise<Response> {
    const deviceId = await this.deviceId();
    return this.cloud(method, path, {
      headers: {
        accept: 'application/json',
        [A2A_DEVICE_HEADER]: deviceId,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  private async mapHttpError(response: Response): Promise<A2aCloudError> {
    const body = await this.readObject(response);
    const cloudCode = typeof body.error === 'string' ? body.error : '';
    const maxHops = typeof body.maxHops === 'number' ? body.maxHops : undefined;
    switch (response.status) {
    case 400: return new A2aCloudError('invalid_message', 400);
    case 401: return new A2aCloudError('session_expired', 401);
    case 403:
      return new A2aCloudError(cloudCode === 'agent_not_owned' || cloudCode === 'agent_posting_disabled' ? cloudCode : 'unknown', 403);
    case 404:
      return new A2aCloudError(cloudCode === 'recipient_not_found' ? 'recipient_not_found' : 'not_found', 404);
    case 409:
      if (cloudCode === 'a2a_hop_limit_reached') return new A2aCloudError('a2a_hop_limit_reached', 409, maxHops);
      return new A2aCloudError(cloudCode === 'client_message_id_reused' ? 'client_message_id_reused' : 'unknown', 409);
    case 429: return new A2aCloudError('rate_limited', 429);
    default:
      return response.status >= 500
        ? new A2aCloudError('cloud_unreachable', response.status, undefined, true)
        : new A2aCloudError('unknown', response.status);
    }
  }

  private postFailure(error: A2aCloudError): Extract<A2aPostResult, { ok: false }> {
    return {
      ok: false,
      code: error.code,
      ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
      ...(error.maxHops !== undefined ? { maxHops: error.maxHops } : {}),
      retriable: error.retriable,
    };
  }

  private async readObject(response: Response): Promise<Record<string, unknown>> {
    const value: unknown = await response.json().catch(() => ({}));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  }
}

/** Loads cloudFetch on demand to keep controller imports from eagerly loading the Cloud transport. */
class LazyCloudRequester {
  async request(...args: Parameters<typeof cloudRequest>): Promise<Response> {
    return (await import('./cloud/cloudFetch')).cloudRequest(...args);
  }
}

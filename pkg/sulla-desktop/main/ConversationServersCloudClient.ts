// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { cloudRequest } from './cloud/cloudFetch';
import { ConversationServerIdRule } from '../shared/conversationDiscoveryContract';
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
export type ConversationServerDiscovery = 'listed' | 'unlisted' | 'invite_only';
/** Staff-managed Discover facts Cloud attaches to listed public servers; absent when neither applies. */
export type ConversationServerDiscoverMetadata = { official?: true; popularity?: { rank: number; expiresAt: number } };
type ConversationServerDto = {
  id: string; name: string; visibility: 'public' | 'organization'; orgId?: string; ownerUserId: string; notificationDefault: ConversationServerNotificationLevel;
  discovery?: ConversationServerDiscovery; joined?: boolean; createdAt?: string; discoverMetadata?: ConversationServerDiscoverMetadata;
};
/** Display-only Discover row: owner and notification fields never leave the main process. */
export type ConversationDiscoverServer = Pick<ConversationServerDto, 'id' | 'name' | 'joined' | 'discovery' | 'discoverMetadata'> & { visibility: 'public' };
/** Membership confirmation Cloud returns for both public join and invite redemption. */
export type ConversationServerMembershipResult = { serverId: string; joined: true };

/** Carries the Cloud HTTP status without echoing request input (invite tokens) into the message. */
export class ConversationServerMembershipError extends Error {
  constructor(public readonly status?: number) {
    super('Conversation server membership request failed');
    this.name = 'ConversationServerMembershipError';
  }
}
type ConversationChannelDto = { id: string; serverId: string; name: string; kind: 'text' | 'a2a' | 'announcement'; private: boolean; memberUserIds?: string[] };
export type ConversationChannelMessage = {
  id: string; seq: number; authorUserId: string; authorAgentId?: string | null; kind: string; body: string; createdAt: string;
  serverId?: string; channelId?: string; mentions?: string[]; editedAt?: string | null; threadRootId?: string | null;
  replyCount?: number; reactions?: Array<{ emoji: string; count: number; reactedByMe: boolean }>; pinnedAt?: string | null;
  agentCard?: { registrationId: string; displayName: string | null; ownerDisplayName: string | null; deviceId: string; deviceLabel: string | null } | null;
  recipientAgentId?: string | null; originDeviceId?: string | null; clientMessageId?: string | null; a2aHopCount?: number | null;
  systemKind?: string | null; maxHops?: number | null; recipient?: { registrationId: string; displayName: string | null } | null;
};
type ConversationServerMemberDto = { userId: string; role: string };

/** Sender tools need an id and reason when Cloud may have accepted an unconfirmed post. */
export type ConversationA2aUnknownStateResult = Extract<A2aPostResult, { ok: false }> & {
  clientMessageId: string;
  outcome: 'unknown';
  reason: string;
};
export type ConversationA2aPostResult = A2aPostResult | ConversationA2aUnknownStateResult;

export class A2aCloudError extends Error {
  readonly diagnosticCause?: Readonly<{ name: string; message: string }>;

  constructor(
    public readonly code: A2aErrorCode,
    public readonly httpStatus?: number,
    public readonly maxHops?: number,
    public readonly retriable = false,
    cause?: unknown,
  ) {
    super(code);
    this.name = 'A2aCloudError';
    if (cause !== undefined) this.diagnosticCause = A2aCloudError.describeCause(cause);
  }

  /** Only safe error metadata is retained; request/response bodies and credentials never enter logs. */
  static describeCause(error: unknown): Readonly<{ name: string; message: string }> {
    const name = error instanceof Error && error.name ? error.name : 'NonError';
    const message = error instanceof Error ? error.message : 'Non-error rejection';
    return {
      name: A2aCloudError.sanitizeDiagnosticValue(name),
      message: A2aCloudError.sanitizeDiagnosticValue(message),
    };
  }

  private static sanitizeDiagnosticValue(value: string): string {
    const sanitized = value
      .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\b/g, '[redacted token]')
      .replace(/((?:access|refresh|id)[_-]?token\s*[:=]\s*)[^\s,;&]+/gi, '$1[redacted]')
      .replace(/((?:authorization|cookie|set-cookie)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
      .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted value]');
    if (/^\s*[\[{<]/.test(sanitized) || /\b(?:request|response)\s+body\b/i.test(sanitized) || /\b(?:body|payload)\s*[:=]/i.test(sanitized)) {
      return '[message omitted: may contain body data]';
    }
    if (/\b(?:token|secret|credential|authorization|cookie|bearer)\b/i.test(sanitized)) {
      return '[message omitted: may contain credentials]';
    }
    return sanitized.slice(0, 300);
  }
}

/** Reads server/channel contracts over the brokered Cloud request path; credentials never leave cloudRequest. */
export class ConversationServersCloudClient {
  /** Same shape Cloud enforces on POST /conversation-servers/invites/accept. */
  private static readonly INVITE_TOKEN = /^[0-9a-f-]{72}$/;
  private static readonly SERVER_IDS = new ConversationServerIdRule();
  private readonly loggedA2aCauses = new Set<string>();

  constructor(
    private readonly cloud: CloudRequester = (...args) => new LazyCloudRequester().request(...args),
    private readonly deviceId: DeviceIdReader = async() => (await import('./deviceIdentity')).getDesktopDeviceId(),
    private readonly delay: Delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
    private readonly logger: Pick<Console, 'warn'> = console,
  ) {}

  async list(orgId?: string): Promise<ConversationServerDto[]> {
    const query = orgId ? `?orgId=${encodeURIComponent(orgId)}` : '';
    try {
      const response = await this.requestRaw('GET', `/conversation-servers${query}`);
      if (response.status === 401) throw new A2aCloudError('session_expired', 401);
      if (!response.ok) throw new Error(`Conversation servers unavailable (${response.status})`);
      const body = await response.json() as Record<string, unknown>;
      return Array.isArray(body.servers) ? body.servers as ConversationServerDto[] : [];
    } catch (error) {
      if (error instanceof A2aCloudError) throw error;
      if (this.isNotSignedIn(error)) throw new A2aCloudError('session_expired');
      throw error;
    }
  }

  /** Listed public servers (Cloud's default browse scope), projected to display fields only. */
  async discover(): Promise<ConversationDiscoverServer[]> {
    const servers = await this.list();
    return servers
      .filter(server => server.visibility === 'public' && !server.orgId && server.discovery === 'listed' && typeof server.joined === 'boolean')
      .map(server => ({
        id: server.id,
        name: server.name,
        visibility: 'public' as const,
        discovery: server.discovery,
        joined: server.joined,
        ...(server.discoverMetadata ? { discoverMetadata: server.discoverMetadata } : {}),
      }));
  }

  /** Self-join a listed public server. Cloud answers 404 for anything the caller may not join. */
  async join(serverId: string): Promise<ConversationServerMembershipResult> {
    if (!ConversationServersCloudClient.SERVER_IDS.accepts(serverId)) throw new ConversationServerMembershipError(400);
    return this.membershipRequest(`/conversation-servers/${encodeURIComponent(serverId)}/join`, {}, serverId);
  }

  /** Redeem an invite token. The token is validated before it leaves the device and never logged or echoed. */
  async acceptInvite(token: string): Promise<ConversationServerMembershipResult> {
    if (!ConversationServersCloudClient.INVITE_TOKEN.test(token)) throw new ConversationServerMembershipError(400);
    return this.membershipRequest('/conversation-servers/invites/accept', { token });
  }

  private async membershipRequest(path: string, body: Record<string, unknown>, expectedServerId?: string): Promise<ConversationServerMembershipResult> {
    let response: Response;
    try {
      response = await this.requestRaw('POST', path, body);
    } catch (error) {
      if (this.isNotSignedIn(error)) throw new ConversationServerMembershipError(401);
      throw new ConversationServerMembershipError();
    }
    if (!response.ok) throw new ConversationServerMembershipError(response.status);
    const result = await this.readObject(response);
    const serverId = ConversationServersCloudClient.SERVER_IDS.accepts(result.serverId) ? result.serverId : '';
    if (result.joined !== true || !serverId || (expectedServerId !== undefined && serverId !== expectedServerId)) {
      throw new ConversationServerMembershipError(response.status);
    }
    return { serverId, joined: true };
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
    options: { includeReplies?: boolean; limit?: number } = {},
  ): Promise<{ messages: ConversationChannelMessage[]; nextBefore?: number | null; latestSeq?: number; hasMore?: boolean }> {
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Message limit must be between 1 and 100');
    const query = new URLSearchParams({ limit: String(limit) });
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
    let unknownOutcomeReason: string | undefined;

    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        const response = await this.requestRaw('POST', path, body);
        if (response.ok) {
          const payload = await this.readObject(response);
          if (!this.isConversationMessage(payload.message)) {
            unknownOutcomeReason = `Cloud returned an invalid success response (HTTP ${ response.status })`;
            if (attempt < retryDelays.length) {
              await this.delay(retryDelays[attempt]);
              continue;
            }
            return this.unknownPostResult(request.clientMessageId, unknownOutcomeReason, response.status);
          }
          return { ok: true, message: payload.message as ConversationA2aMessage, replayed: payload.replayed === true };
        }

        const failure = await this.mapHttpError(response);
        if (failure.code === 'cloud_unreachable') {
          unknownOutcomeReason = this.unknownReasonFor(failure);
          if (attempt < retryDelays.length) {
            await this.delay(retryDelays[attempt]);
            continue;
          }
          return this.unknownPostResult(request.clientMessageId, unknownOutcomeReason, failure.httpStatus);
        }
        if (unknownOutcomeReason) {
          return this.unknownPostResult(request.clientMessageId, this.unknownReasonFor(failure), failure.httpStatus);
        }
        return this.postFailure(failure);
      } catch (error) {
        unknownOutcomeReason = this.isNotSignedIn(error) ? 'the Cloud session expired before a response was confirmed' : 'Cloud connection failed';
        if (attempt < retryDelays.length) {
          await this.delay(retryDelays[attempt]);
          continue;
        }
        return this.unknownPostResult(request.clientMessageId, unknownOutcomeReason);
      }
    }

    return this.unknownPostResult(request.clientMessageId, unknownOutcomeReason ?? 'Cloud connection failed');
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
      this.logA2aCauseOnce(error);
      if (this.isNotSignedIn(error)) throw new A2aCloudError('session_expired', undefined, undefined, false, error);
      throw new A2aCloudError('cloud_unreachable', undefined, undefined, true, error);
    }
  }

  private logA2aCauseOnce(error: unknown): void {
    const cause = A2aCloudError.describeCause(error);
    const key = JSON.stringify(cause);
    if (!this.loggedA2aCauses.has(key)) {
      this.loggedA2aCauses.add(key);
      this.logger.warn(`[ConversationServersCloudClient] A2A Cloud request cause: ${ cause.name }: ${ cause.message }`);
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

  private isConversationMessage(value: unknown): value is ConversationA2aMessage {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const message = value as Record<string, unknown>;
    return typeof message.id === 'string' && typeof message.seq === 'number';
  }

  private unknownPostResult(clientMessageId: string, reason: string, httpStatus?: number): ConversationA2aUnknownStateResult {
    return {
      ok: false,
      code: 'cloud_unreachable',
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      retriable: true,
      clientMessageId,
      outcome: 'unknown',
      reason,
    };
  }

  private unknownReasonFor(error: A2aCloudError): string {
    switch (error.code) {
    case 'session_expired': return 'the Cloud session expired during a retry';
    case 'rate_limited': return 'Cloud rate-limited a retry';
    case 'agent_not_owned': return 'Cloud could not verify the sender registration on a retry';
    case 'agent_posting_disabled': return 'agent messaging was refused on a retry';
    case 'recipient_not_found': return 'Cloud could not find the recipient on a retry';
    case 'not_found': return 'Cloud could not find the channel or server on a retry';
    case 'client_message_id_reused': return 'Cloud reports this idempotency key was used for different content';
    case 'a2a_hop_limit_reached': return `the conversation reached its ${ error.maxHops ?? 10 }-hop limit on a retry`;
    case 'invalid_message': return 'Cloud rejected the message as invalid on a retry';
    case 'cloud_unreachable': return `Cloud returned a temporary server error${ error.httpStatus ? ` (HTTP ${ error.httpStatus })` : '' }`;
    case 'unknown': return `Cloud returned an unclassified refusal${ error.httpStatus ? ` (HTTP ${ error.httpStatus })` : '' }`;
    }
  }

  private isNotSignedIn(error: unknown): boolean {
    return error instanceof Error && /not signed in to sulla cloud/i.test(error.message);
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

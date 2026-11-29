// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  ConversationChannelCapabilities,
  ConversationChannelInteractionResult,
  ConversationChannelMessagesRequest,
  ConversationChannelPageCursor,
  ConversationChannelPinRequest,
  ConversationChannelReactionRequest,
  ConversationChannelReplyRequest,
  ConversationChannelScope,
  ConversationChannelThreadRequest,
} from '../shared/conversationChannelContract';
import type { cloudRequest } from './cloud/cloudFetch';

type CloudRequester = typeof cloudRequest;
type CloudObject = Record<string, unknown>;
type CloudInteractionResult = ConversationChannelInteractionResult<CloudObject>;
type InteractionCapability = keyof ConversationChannelCapabilities;
type ChannelMessageMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** Cloud channel interactions and org-verified full-message reads. */
export class ConversationChannelInteractionsCloudClient {
  private readonly capabilityCacheTtlMs = 60_000;
  private joinedServerListCache?: { promise: Promise<CloudObject>; expiresAt: number };
  private readonly organizationServerListCache = new Map<string, { promise: Promise<CloudObject>; expiresAt: number }>();

  constructor(
    private readonly cloud: CloudRequester = (...args) => new LazyCloudRequester().request(...args),
    private readonly now: () => number = () => Date.now(),
  ) {}

  async capabilities(orgId: string): Promise<ConversationChannelCapabilities> {
    if (typeof orgId !== 'string' || !orgId.trim()) throw new Error('Select an organization.');
    const servers = await this.organizationServers(orgId);
    return this.readCapabilities(servers);
  }

  async messagesFull(input: ConversationChannelMessagesRequest): Promise<CloudObject> {
    this.assertInput(input);
    const query = this.pageQuery(input);
    await this.requireOrganizationServer(input);
    return this.request('GET', `${this.messagePath(input)}?${query}`);
  }

  async listThread(input: ConversationChannelThreadRequest): Promise<CloudInteractionResult> {
    this.assertInput(input);
    this.assertIdentifier(input.rootId, 'Thread root');
    const query = this.pageQuery(input.cursor);
    return this.interaction(input, 'conversationChannelThreads', () => {
      const rootId = encodeURIComponent(input.rootId);
      return this.request('GET', `${this.messagePath(input)}/${rootId}/thread?${query}`);
    });
  }

  async postReply(input: ConversationChannelReplyRequest): Promise<CloudInteractionResult> {
    this.assertInput(input);
    this.assertIdentifier(input.rootId, 'Thread root');
    if (typeof input.body !== 'string') throw new Error('Reply text is required.');
    return this.interaction(input, 'conversationChannelThreads', () => {
      const rootId = encodeURIComponent(input.rootId);
      return this.request('POST', `${this.messagePath(input)}/${rootId}/thread`, { body: input.body });
    });
  }

  async addReaction(input: ConversationChannelReactionRequest): Promise<CloudInteractionResult> {
    this.assertInput(input);
    return this.changeReaction(input, 'PUT');
  }

  async removeReaction(input: ConversationChannelReactionRequest): Promise<CloudInteractionResult> {
    this.assertInput(input);
    return this.changeReaction(input, 'DELETE');
  }

  async pin(input: ConversationChannelPinRequest): Promise<CloudInteractionResult> {
    this.assertInput(input);
    return this.changePin(input, 'PUT');
  }

  async unpin(input: ConversationChannelPinRequest): Promise<CloudInteractionResult> {
    this.assertInput(input);
    return this.changePin(input, 'DELETE');
  }

  private async changeReaction(input: ConversationChannelReactionRequest, method: 'PUT' | 'DELETE'): Promise<CloudInteractionResult> {
    this.assertIdentifier(input.messageId, 'Message');
    this.assertIdentifier(input.emoji, 'Reaction');
    if (input.emoji.length > 32) throw new Error('Reaction is too long.');
    return this.interaction(input, 'conversationChannelReactions', () => {
      const messageId = encodeURIComponent(input.messageId);
      return this.request(method, `${this.messagePath(input)}/${messageId}/reactions`, { emoji: input.emoji });
    });
  }

  private async changePin(input: ConversationChannelPinRequest, method: 'PUT' | 'DELETE'): Promise<CloudInteractionResult> {
    this.assertIdentifier(input.messageId, 'Message');
    return this.interaction(input, 'conversationChannelPins', () => {
      const messageId = encodeURIComponent(input.messageId);
      return this.request(method, `${this.messagePath(input)}/${messageId}/pin`);
    });
  }

  private async interaction(
    input: ConversationChannelScope,
    capability: InteractionCapability,
    request: () => Promise<CloudObject>,
  ): Promise<CloudInteractionResult> {
    this.assertChannelScope(input);
    const servers = input.orgId === undefined
      ? await this.joinedServerList()
      : await this.requireOrganizationServer({ ...input, orgId: input.orgId });
    const capabilities = this.readCapabilities(servers);
    if (!capabilities[capability]) return { supported: false, capability };
    return { supported: true, value: await request() };
  }

  private async requireOrganizationServer(input: ConversationChannelScope & { orgId: string }): Promise<CloudObject> {
    if (![input.orgId, input.serverId, input.channelId].every((value) => typeof value === 'string' && value.trim())) {
      throw new Error('Organization, server, and channel are required.');
    }
    const servers = await this.organizationServers(input.orgId);
    const rows = Array.isArray(servers.servers) ? servers.servers : [];
    const belongsToOrg = rows.some((candidate) => {
      const server = this.asObject(candidate);
      return server?.id === input.serverId && server.orgId === input.orgId && server.visibility === 'organization';
    });
    if (!belongsToOrg) throw new Error('Conversation server is not available in the selected organization.');
    return servers;
  }

  private async organizationServers(orgId: string): Promise<CloudObject> {
    if (typeof orgId !== 'string' || !orgId.trim()) throw new Error('Select an organization.');
    const cached = this.organizationServerListCache.get(orgId);
    if (cached && cached.expiresAt > this.now()) return cached.promise;

    const entry: { promise: Promise<CloudObject>; expiresAt: number } = {
      promise: Promise.resolve({}),
      expiresAt: Number.POSITIVE_INFINITY,
    };
    entry.promise = this.request('GET', `/conversation-servers?orgId=${encodeURIComponent(orgId)}`)
      .then((servers) => {
        entry.expiresAt = this.now() + this.capabilityCacheTtlMs;
        return servers;
      })
      .catch((error: unknown) => {
        if (this.organizationServerListCache.get(orgId) === entry) this.organizationServerListCache.delete(orgId);
        throw error;
      });
    this.organizationServerListCache.set(orgId, entry);
    return entry.promise;
  }

  private async joinedServerList(): Promise<CloudObject> {
    const cached = this.joinedServerListCache;
    if (cached && cached.expiresAt > this.now()) return cached.promise;

    const entry: { promise: Promise<CloudObject>; expiresAt: number } = {
      promise: Promise.resolve({}),
      expiresAt: Number.POSITIVE_INFINITY,
    };
    entry.promise = this.request('GET', '/conversation-servers?scope=joined')
      .then((servers) => {
        entry.expiresAt = this.now() + this.capabilityCacheTtlMs;
        return servers;
      })
      .catch((error: unknown) => {
        if (this.joinedServerListCache === entry) this.joinedServerListCache = undefined;
        throw error;
      });
    this.joinedServerListCache = entry;
    return entry.promise;
  }

  private readCapabilities(body: CloudObject): ConversationChannelCapabilities {
    return {
      conversationChannelThreads: body.conversationChannelThreads === true,
      conversationChannelReactions: body.conversationChannelReactions === true,
      conversationChannelPins: body.conversationChannelPins === true,
    };
  }

  private assertIdentifier(value: unknown, label: string): asserts value is string {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} identifier is required.`);
  }

  private assertInput(value: unknown): asserts value is Record<string, unknown> {
    if (this.asObject(value) === undefined) throw new Error('Conversation channel input must be a non-null object.');
  }

  private assertChannelScope(input: ConversationChannelScope): void {
    if (![input.serverId, input.channelId].every((value) => typeof value === 'string' && value.trim())) {
      throw new Error('Server and channel are required.');
    }
  }

  private messagePath(input: ConversationChannelScope): string {
    return `/conversation-servers/${encodeURIComponent(input.serverId)}/channels/${encodeURIComponent(input.channelId)}/messages`;
  }

  private pageQuery(cursor?: ConversationChannelPageCursor | null): string {
    const page = cursor ?? {};
    if (typeof page !== 'object' || Array.isArray(page)) throw new Error('Invalid message cursor.');
    if (page.before !== undefined && page.after !== undefined) throw new Error('Choose either a before or after cursor.');
    for (const value of [page.before, page.after]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new Error('Invalid message cursor.');
    }
    if (page.limit !== undefined && !Number.isSafeInteger(page.limit)) throw new Error('Invalid message limit.');
    const boundedLimit = Math.min(100, Math.max(1, page.limit ?? 100));
    const query = new URLSearchParams();
    if (page.before !== undefined) query.set('before', String(page.before));
    if (page.after !== undefined) query.set('after', String(page.after));
    query.set('limit', String(boundedLimit));
    return query.toString();
  }

  private asObject(value: unknown): CloudObject | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as CloudObject : undefined;
  }

  private async request(method: ChannelMessageMethod, path: string, body?: unknown): Promise<CloudObject> {
    let response: Response;
    try {
      response = await this.cloud(method, path, {
        headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new Error('Conversation channel interactions are unavailable.');
    }
    if (!response.ok) throw new Error(`Conversation channel interactions unavailable (${response.status}).`);
    let value: unknown;
    try { value = await response.json(); }
    catch { throw new Error('Conversation channel interactions returned an invalid response.'); }
    const result = this.asObject(value);
    if (!result) throw new Error('Conversation channel interactions returned an invalid response.');
    return result;
  }
}

/** Loads cloudFetch on demand so importing IPC controllers does not eagerly load the Cloud transport. */
class LazyCloudRequester {
  async request(...args: Parameters<typeof cloudRequest>): Promise<Response> {
    return (await import('./cloud/cloudFetch')).cloudRequest(...args);
  }
}

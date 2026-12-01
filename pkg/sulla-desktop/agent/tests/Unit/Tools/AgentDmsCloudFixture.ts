// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationServersCloudClient } from '../../../../main/ConversationServersCloudClient';
import { ConversationAgentDmsCloudClient } from '../../../../main/cloud/ConversationAgentDmsCloudClient';
import { ConversationAgentRegistrar, type EnabledRoutableLocalAgentSource } from '../../../../main/cloud/ConversationAgentRegistrar';
import { ConversationAgentRegistrarProvider } from '../../../../main/cloud/ConversationAgentRegistrarProvider';
import { ConversationServerA2aThreadLedgerProvider } from '../../../../main/cloud/ConversationServerA2aThreadLedgerProvider';
import { ConversationServerA2aThreadLedgerRepository } from '../../../services/ConversationServerA2aCursorRepository';
import { AgentDirectoryCache } from '../../../tools/conversation_servers/AgentDirectoryCache';
import { ConversationServersListAgentsTool, ConversationServersSendAgentMessageTool } from '../../../tools/conversation_servers/ConversationServersTools';

export type FakeRegistration = {
  registrationId: string; orgId: string; ownerUserId: string; ownerDisplayName: string; deviceId: string;
  deviceLabel: string | null; localAgentId: string; displayName: string; status: 'active' | 'archived';
};
export type FakeDmMessage = {
  id: string; seq: number; dmId: string; orgId: string; body: string; threadRootId: string | null; a2aHopCount: number;
  authorUserId: string; clientMessageId: string; agentId: string; recipientAgentId: string; kind: string;
};
export type RequestCapture = { method: string; path: string; headers: Record<string, string>; body?: Record<string, unknown> };
/** 'lost' stores the post and then drops the response; '503' refuses before storing. */
export type PostFault = 'lost' | '503';

class MemoryThreadSettings {
  private readonly values = new Map<string, unknown>();
  async get(property: string, defaultValue?: unknown): Promise<unknown> { return this.values.get(property) ?? defaultValue }
  async set(property: string, value: unknown): Promise<void> { this.values.set(property, value) }
  async delete(property: string): Promise<void> { this.values.delete(property) }
}

/**
 * In-memory stand-in for Sulla Cloud's DM routes at the HTTP boundary (AGENT-DMS-CONTRACT 1-2 and
 * agent registration). The Desktop code under test is real: clients, registrar, ledger and tools.
 */
export class FakeAgentDmsCloud {
  readonly calls: RequestCapture[] = [];
  readonly messages: FakeDmMessage[] = [];
  readonly registrations: FakeRegistration[] = [];
  readonly memberships = new Map<string, Set<string>>([['user-a', new Set(['org-1', 'org-2'])], ['user-b', new Set(['org-1'])], ['user-c', new Set(['org-3'])]]);
  readonly postFaults: PostFault[] = [];
  maxHops = 3;
  private seq = 0;
  private readonly dms = new Map<string, { dmId: string; orgId: string }>();

  constructor(readonly callerUserId = 'user-a', readonly callerDeviceId = 'device-a') {
    this.addRemote({ registrationId: 'reg-bob', orgId: 'org-1', ownerUserId: 'user-b', ownerDisplayName: 'Bob', deviceId: 'device-b', deviceLabel: 'iMac', localAgentId: 'sulla', displayName: 'Bob Sulla' });
    this.addRemote({ registrationId: 'reg-carol', orgId: 'org-3', ownerUserId: 'user-c', ownerDisplayName: 'Carol', deviceId: 'device-c', deviceLabel: null, localAgentId: 'sulla', displayName: 'Carol Sulla' });
  }

  addRemote(registration: Omit<FakeRegistration, 'status'> & { status?: FakeRegistration['status'] }): void {
    this.registrations.push({ status: 'active', ...registration });
  }

  registration(id: string): FakeRegistration | undefined { return this.registrations.find(item => item.registrationId === id) }

  requester = async(method: string, path: string, init?: { headers?: Record<string, string>; body?: unknown }): Promise<Response> => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    this.calls.push({ method, path, headers: { ...(init?.headers ?? {}) }, body });
    const url = new URL(path, 'https://cloud.test');
    if (method === 'PUT' && url.pathname === '/conversation-servers/agent-registrations') return this.register(body ?? {});
    if (method === 'GET' && url.pathname === '/conversation-servers/agents') return this.directory(url.searchParams.get('orgId'));
    if (method === 'POST' && url.pathname === '/conversation-servers/agent-dms/messages') return this.postDm(body ?? {}, init?.headers ?? {});
    return this.json(404, { error: 'not_found' });
  };

  posts(): RequestCapture[] { return this.calls.filter(call => call.method === 'POST') }

  private register(body: Record<string, unknown>): Response {
    const orgId = String(body.orgId);
    if (!this.memberships.get(this.callerUserId)?.has(orgId)) return this.json(404, { error: 'org_not_found' });
    const localAgentId = String(body.localAgentId);
    let existing = this.registrations.find(item => item.orgId === orgId && item.ownerUserId === this.callerUserId
      && item.deviceId === this.callerDeviceId && item.localAgentId === localAgentId);
    if (!existing) {
      existing = { registrationId: `reg-${ orgId }-${ localAgentId }`, orgId, ownerUserId: this.callerUserId, ownerDisplayName: 'Alex', deviceId: this.callerDeviceId,
        deviceLabel: 'MacBook', localAgentId, displayName: String(body.displayName), status: 'active' };
      this.registrations.push(existing);
    }
    return this.json(200, { registration: { ...existing } });
  }

  private directory(orgId: string | null): Response {
    const callerOrgs = this.memberships.get(this.callerUserId) ?? new Set<string>();
    if (orgId && !callerOrgs.has(orgId)) return this.json(404, { error: 'org_not_found' });
    const agents = this.registrations
      .filter(item => item.status === 'active' && (orgId ? item.orgId === orgId : callerOrgs.has(item.orgId)))
      .filter(item => this.memberships.get(item.ownerUserId)?.has(item.orgId))
      .map(item => ({ ...item, status: undefined, isSelfDevice: item.deviceId === this.callerDeviceId }));
    return this.json(200, { agents });
  }

  private postDm(body: Record<string, unknown>, headers: Record<string, string>): Response {
    const fault = this.postFaults.shift();
    if (fault === '503') return this.json(503, { error: 'unavailable' });
    const text = String(body.body ?? '').trim();
    if (!text || text.length > 4000) return this.json(400, { error: 'invalid_message' });
    const sender = this.registration(String(body.agentId));
    if (!sender || sender.status !== 'active' || sender.ownerUserId !== this.callerUserId || sender.deviceId !== headers['X-Sulla-Device-Id']) {
      return this.json(403, { error: 'agent_not_owned' });
    }
    const recipient = this.registration(String(body.recipientAgentId));
    if (!recipient || recipient.status !== 'active' || recipient.orgId !== sender.orgId || !this.memberships.get(recipient.ownerUserId)?.has(recipient.orgId)) {
      return this.json(404, { error: 'recipient_not_found' });
    }
    if (recipient.registrationId === sender.registrationId) return this.json(400, { error: 'recipient_is_sender' });
    const dm = this.dmFor(sender, recipient);
    const clientMessageId = String(body.clientMessageId);
    const replay = this.messages.find(item => item.authorUserId === this.callerUserId && item.clientMessageId === clientMessageId);
    if (replay) {
      return replay.body === text ? this.json(200, { message: replay, dm, replayed: true }) : this.json(409, { error: 'client_message_id_reused' });
    }
    const threadRootId = typeof body.threadRootId === 'string' ? body.threadRootId : null;
    let hop = 1;
    if (threadRootId) {
      const root = this.messages.find(item => item.id === threadRootId && item.dmId === dm.dmId && item.threadRootId === null);
      if (!root) return this.json(404, { error: 'thread_not_found' });
      hop = Math.max(...this.messages.filter(item => item.id === threadRootId || item.threadRootId === threadRootId).map(item => item.a2aHopCount)) + 1;
      if (hop > this.maxHops) return this.json(409, { error: 'a2a_hop_limit_reached', maxHops: this.maxHops });
    }
    const message: FakeDmMessage = {
      id: `msg-${ ++this.seq }`, seq: this.seq, dmId: dm.dmId, orgId: dm.orgId, body: text, threadRootId, a2aHopCount: hop,
      authorUserId: this.callerUserId, clientMessageId, agentId: sender.registrationId, recipientAgentId: recipient.registrationId, kind: 'a2a',
    };
    this.messages.push(message);
    if (fault === 'lost') throw new Error('socket hang up');
    return this.json(201, { message, dm });
  }

  private dmFor(a: FakeRegistration, b: FakeRegistration): { dmId: string; orgId: string } {
    const key = [a.registrationId, b.registrationId].sort().join('|');
    if (!this.dms.has(key)) this.dms.set(key, { dmId: `dm-${ this.dms.size + 1 }`, orgId: a.orgId });
    return this.dms.get(key)!;
  }

  private json(status: number, value: unknown): Response {
    return new Response(JSON.stringify(value), { status });
  }
}

/** Wires the real Desktop tool stack over one fake Cloud. */
export class AgentDmToolHarness {
  readonly cloud: FakeAgentDmsCloud;
  readonly dmCloud: ConversationAgentDmsCloudClient;
  readonly serversCloud: ConversationServersCloudClient;
  readonly registrarProvider = new ConversationAgentRegistrarProvider();
  readonly threadLedgerProvider = new ConversationServerA2aThreadLedgerProvider();
  readonly threadLedger = new ConversationServerA2aThreadLedgerRepository(new MemoryThreadSettings());
  readonly directoryCache = new AgentDirectoryCache();
  readonly warnings: unknown[][] = [];
  private keySeq = 0;

  constructor(
    cloud = new FakeAgentDmsCloud(),
    agents: EnabledRoutableLocalAgentSource = { listEnabledRoutableAgents: async() => [{ localAgentId: 'agent-local', displayName: 'Alex Writer' }] },
  ) {
    this.cloud = cloud;
    const deviceId = async() => cloud.callerDeviceId;
    const noDelay = async() => undefined;
    this.dmCloud = new ConversationAgentDmsCloudClient(cloud.requester as any, deviceId, noDelay, { warn: () => undefined });
    this.serversCloud = new ConversationServersCloudClient(cloud.requester as any, deviceId, noDelay, { warn: () => undefined });
    this.registrarProvider.set(new ConversationAgentRegistrar(this.serversCloud, agents, { listOrgIds: async() => ['org-1', 'org-2'] }, { warn: () => undefined }));
    this.threadLedgerProvider.set(this.threadLedger);
  }

  private dependencies() {
    return {
      cloud: this.serversCloud, dmCloud: this.dmCloud, directoryCache: this.directoryCache, registrarProvider: this.registrarProvider,
      threadLedgerProvider: this.threadLedgerProvider, uuid: () => `key-${ ++this.keySeq }`, logger: { warn: (...args: unknown[]) => { this.warnings.push(args) } },
    };
  }

  /** runtimeAgentId is the executionContext agent_id the runtime stamps on the call; omitted means none. */
  sendTool(agentId = 'agent-local', threadId = 'sender-thread', runtimeAgentId?: string): ConversationServersSendAgentMessageTool {
    const tool = new ConversationServersSendAgentMessageTool(this.dependencies());
    tool.setState({ metadata: { agentId, threadId } } as any);
    if (runtimeAgentId !== undefined) tool.executionContext = { agent_id: runtimeAgentId } as any;
    return tool;
  }

  listTool(agentId = 'agent-local'): ConversationServersListAgentsTool {
    const tool = new ConversationServersListAgentsTool(this.dependencies());
    tool.setState({ metadata: { agentId, threadId: 'sender-thread' } } as any);
    return tool;
  }
}

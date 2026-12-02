// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationServersCloudClient } from '../../../../main/ConversationServersCloudClient';
import { ConversationAgentRegistrar } from '../../../../main/cloud/ConversationAgentRegistrar';
import { ConversationAgentRegistrarProvider } from '../../../../main/cloud/ConversationAgentRegistrarProvider';
import { ConversationServerA2aThreadLedgerRepository } from '../../../services/ConversationServerA2aCursorRepository';
import { ConversationServerA2aThreadLedgerProvider } from '../../../../main/cloud/ConversationServerA2aThreadLedgerProvider';
import { ConversationServersListAgentsTool, ConversationServersSendAgentMessageTool } from '../../../tools/conversation_servers/ConversationServersTools';
import { toolDecisionPort, UnavailableToolDecisionPort, type ToolDecisionPort } from '../../../tools/toolDecisionPort';

/** These specs cover messaging behavior, not the approval gate: the human approval inbox counts as having allowed the call. */
class NoApprovalNeededPort implements ToolDecisionPort {
  async requiresApproval(): Promise<boolean> { return false }
  async request(): Promise<never> { throw new Error('approval was not expected') }
}

type RequestCapture = { method: string; path: string; body?: Record<string, unknown> };

class MemoryThreadSettings {
  private readonly values = new Map<string, unknown>();
  async get(property: string, defaultValue?: unknown): Promise<unknown> { return this.values.get(property) ?? defaultValue }
  async set(property: string, value: unknown): Promise<void> { this.values.set(property, value) }
  async delete(property: string): Promise<void> { this.values.delete(property) }
}

class ConversationServersHttpFixture {
  readonly calls: RequestCapture[] = [];
  readonly threadLedgerProvider = new ConversationServerA2aThreadLedgerProvider();
  readonly threadLedger = new ConversationServerA2aThreadLedgerRepository(new MemoryThreadSettings());

  constructor(private readonly visibility: 'public' | 'organization' = 'organization', private readonly joinedPublic = true) {
    this.threadLedgerProvider.set(this.threadLedger);
  }

  client(): ConversationServersCloudClient {
    return new ConversationServersCloudClient(async(method, path, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      this.calls.push({ method, path, body });
      if (method === 'GET' && path === '/conversation-servers') {
        return new Response(JSON.stringify({ servers: [{ id: 'server-1', name: 'Test', visibility: this.visibility, orgId: this.visibility === 'organization' ? 'org-1' : undefined }] }), { status: 200 });
      }
      if (method === 'GET' && path === '/conversation-servers?scope=joined') {
        const servers = this.visibility === 'public' && this.joinedPublic
          ? [{ id: 'server-1', name: 'Test', visibility: 'public', joined: true }]
          : [];
        return new Response(JSON.stringify({ servers }), { status: 200 });
      }
      if (method === 'PUT' && path === '/conversation-servers/agent-registrations') {
        return new Response(JSON.stringify({ registration: {
          registrationId: `reg-${ String(body?.localAgentId) }`, orgId: String(body?.orgId), ownerUserId: 'user-1',
          deviceId: 'device-1', localAgentId: String(body?.localAgentId), displayName: String(body?.displayName), status: 'active',
        } }), { status: 200 });
      }
      if (method === 'GET' && path.endsWith('/agents')) {
        return new Response(JSON.stringify({ agents: [{ registrationId: 'reg-remote', localAgentId: 'agent-remote', displayName: 'Remote Writer', ownerUserId: 'owner-2', ownerDisplayName: 'Casey', deviceId: 'device-remote', deviceLabel: 'Studio Mac', isSelfDevice: false }] }), { status: 200 });
      }
      if (method === 'POST' && (path.endsWith('/messages') || path.endsWith('/thread'))) {
        return new Response(JSON.stringify({ message: { id: 'message-1', seq: 17, body: String(body?.body) }, replayed: false }), { status: 200 });
      }
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return new Response('{}', { status: 200 });
    }, async() => 'device-1', async() => undefined);
  }

  registrar(cloud: ConversationServersCloudClient): ConversationAgentRegistrar {
    return new ConversationAgentRegistrar(cloud, {
      listEnabledRoutableAgents: async() => [
        { localAgentId: 'agent-local', displayName: 'Local Writer' },
        { localAgentId: 'another-agent', displayName: 'Another Agent' },
      ],
    }, { listOrgIds: async() => ['org-1'] });
  }

  sendTool(
    cloud: ConversationServersCloudClient,
    registrarProvider: ConversationAgentRegistrarProvider,
    uuid?: () => string,
    options: { threadLedgerProvider?: ConversationServerA2aThreadLedgerProvider; logger?: Pick<Console, 'warn'> } = {},
  ): ConversationServersSendAgentMessageTool {
    return new ConversationServersSendAgentMessageTool({
      cloud, registrarProvider, threadLedgerProvider: options.threadLedgerProvider ?? this.threadLedgerProvider, uuid, logger: options.logger,
    });
  }

  provider(registrar: ConversationAgentRegistrar): ConversationAgentRegistrarProvider {
    const provider = new ConversationAgentRegistrarProvider();
    provider.set(registrar);
    return provider;
  }
}

describe('conversation_servers agent tools', () => {
  beforeEach(() => { toolDecisionPort.register(new NoApprovalNeededPort()) });
  afterEach(() => { toolDecisionPort.register(new UnavailableToolDecisionPort()) });

  it('lists channel agents with person, agent, device, registration, and self-device labels', async() => {
    // risk: data accuracy; a sender must see the actual recipient identity and device before addressing a message
    const fixture = new ConversationServersHttpFixture();
    const cloud = fixture.client();
    const tool = new ConversationServersListAgentsTool({ cloud });
    const result = await tool.call({ serverId: 'server-1', channelId: 'channel-1' });
    expect(result.success).toBe(true);
    expect(result.result).toEqual({ agents: [{
      person: 'Casey', agent: 'Remote Writer', deviceLabel: 'Studio Mac', registrationId: 'reg-remote', isSelfDevice: false,
    }] });
    expect(fixture.calls.map(call => call.path)).toEqual([
      '/conversation-servers',
      '/conversation-servers/server-1/channels/channel-1/agents',
    ]);
  });

  it('reports list_agents session failures with sign-in guidance and list-specific wording', async() => {
    // risk: sign-in; list failures must distinguish an expired session from Cloud unavailability
    const cloud = new ConversationServersCloudClient(async() => new Response('{}', { status: 401 }), async() => 'device-1', async() => undefined);
    const tool = new ConversationServersListAgentsTool({ cloud });
    const result = await tool.call({ serverId: 'server-1', channelId: 'channel-1' });
    expect(result.success).toBe(false);
    expect(String(result.result)).toContain('Could not list agents:');
    expect(String(result.result)).toContain('Sign in again');
  });

  it('allows a caller to post in a joined public server using its active local registration', async() => {
    // risk: delivery; public-server agent messaging must use the owner's joined scope, not an organization-only gate
    const fixture = new ConversationServersHttpFixture('public');
    const cloud = fixture.client();
    const registrar = fixture.registrar(cloud);
    const tool = fixture.sendTool(cloud, fixture.provider(registrar), () => 'unused-key');
    tool.setState({ metadata: { agentId: 'agent-local', threadId: 'local-thread' } } as any);
    await registrar.syncAll();
    const result = await tool.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'reg-remote', message: 'hello' });

    expect(result.success).toBe(true);
    expect(fixture.calls.some(call => call.method === 'GET' && call.path === '/conversation-servers?scope=joined')).toBe(true);
    expect(fixture.calls.find(call => call.method === 'POST')).toMatchObject({
      path: '/conversation-servers/server-1/channels/channel-1/messages',
      body: { senderAgentId: 'reg-agent-local', recipientAgentId: 'reg-remote', body: 'hello', kind: 'a2a' },
    });
  });

  it('still refuses a public server the owner has not joined', async() => {
    // risk: permissions; a public directory listing alone must not grant access to a server
    const fixture = new ConversationServersHttpFixture('public', false);
    const cloud = fixture.client();
    const tool = fixture.sendTool(cloud, fixture.provider(fixture.registrar(cloud)), () => 'unused-key');
    tool.setState({ metadata: { agentId: 'agent-local', threadId: 'local-thread' } } as any);

    const result = await tool.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'reg-remote', message: 'hello' });

    expect(result.success).toBe(false);
    expect(fixture.calls.some(call => call.method === 'POST')).toBe(false);
  });

  it.each([
    ['', false, 0],
    ['  \n ', false, 0],
    ['x', true, 1],
    ['x'.repeat(4000), true, 1],
    ['x'.repeat(4001), false, 0],
  ])('applies A2A length policy before any send: length %i', async(body, accepted, expectedMessages) => {
    // risk: delivery policy; empty and over-limit bodies must never reach Cloud, while boundary bodies remain deliverable
    const fixture = new ConversationServersHttpFixture();
    const cloud = fixture.client();
    const tool = fixture.sendTool(cloud, fixture.provider(fixture.registrar(cloud)), () => 'body-key');
    tool.setState({ metadata: { agentId: 'agent-local', threadId: 'local-thread' } } as any);
    const result = await tool.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'reg-remote', message: body });

    expect(result.success).toBe(accepted);
    expect(fixture.calls.filter(call => call.method === 'POST')).toHaveLength(expectedMessages);
    if (!accepted) expect(fixture.calls).toHaveLength(0);
    if (accepted) expect(fixture.calls.find(call => call.method === 'POST')?.body).toMatchObject({ body: body.trim(), kind: 'a2a' });
  });

  it('uses trusted runtime identity for sender registration and preserves one caller id across the Cloud post', async() => {
    // risk: authorization and duplicate delivery; caller input must never select another local agent's ownership identity
    const fixture = new ConversationServersHttpFixture();
    const cloud = fixture.client();
    const tool = fixture.sendTool(cloud, fixture.provider(fixture.registrar(cloud)), () => 'stable-tool-key');
    tool.executionContext = { agent_id: 'agent-local' } as any;
    tool.setState({ metadata: { agentId: 'agent-local', wsChannel: 'parent-channel', threadId: 'local-thread' } } as any);
    const result = await tool.call({
      serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'reg-remote', message: ' hello ',
      threadRootId: 'root-1', clientMessageId: 'caller-retry-key', senderAgentId: 'argument-spoof',
    });

    expect(result.success).toBe(true);
    expect(result.result).toEqual({ messageId: 'message-1', seq: 17, threadRootId: 'root-1', replayed: false });
    expect(fixture.calls.find(call => call.method === 'POST')).toMatchObject({
      path: '/conversation-servers/server-1/channels/channel-1/messages/root-1/thread',
      body: { kind: 'a2a', body: 'hello', agentId: 'reg-agent-local', recipientAgentId: 'reg-remote', clientMessageId: 'caller-retry-key' },
    });
    expect(fixture.calls.filter(call => call.method === 'PUT')).toHaveLength(1);
    expect(fixture.calls.find(call => call.method === 'PUT')?.body?.localAgentId).toBe('agent-local');
  });

  it('binds the sender chat to a new Cloud root and keeps that mapping for a reply', async() => { // risk: data accuracy and thread continuity; root sends and replies must remain in the caller's existing chat
    const fixture = new ConversationServersHttpFixture();
    const cloud = fixture.client();
    const tool = fixture.sendTool(cloud, fixture.provider(fixture.registrar(cloud)), () => 'thread-key');
    tool.setState({ metadata: { agentId: 'agent-local', threadId: 'sender-thread' } } as any);

    const root = await tool.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'reg-remote', message: 'root message' });
    expect(root.success).toBe(true);
    await expect(fixture.threadLedger.getOrCreateLocalThreadId('server-1', 'channel-1', 'message-1', 'agent-local')).resolves.toBe('sender-thread');

    const reply = await tool.call({ serverId: 'server-1', channelId: 'channel-1', threadRootId: 'message-1', recipientAgentId: 'reg-remote', message: 'reply' });
    expect(reply.success).toBe(true);
    await expect(fixture.threadLedger.getOrCreateLocalThreadId('server-1', 'channel-1', 'message-1', 'agent-local')).resolves.toBe('sender-thread');
    expect(fixture.calls.filter(call => call.method === 'POST').map(call => call.path)).toEqual([
      '/conversation-servers/server-1/channels/channel-1/messages',
      '/conversation-servers/server-1/channels/channel-1/messages/message-1/thread',
    ]);
  });

  it('reports a successful Cloud post even if persisting the local thread binding fails', async() => { // risk: duplicate delivery; do not tell the agent a confirmed post failed and invite a fresh-key resend
    const fixture = new ConversationServersHttpFixture();
    const cloud = fixture.client();
    const brokenLedger = new ConversationServerA2aThreadLedgerProvider();
    brokenLedger.set({
      withLocalThreadBinding: async(_serverId: string, _channelId: string, operation: (bind: () => Promise<string>) => Promise<unknown>) =>
        operation(async() => { throw new Error('settings write failed') }),
    } as any);
    const warnings = vi.fn();
    const tool = fixture.sendTool(cloud, fixture.provider(fixture.registrar(cloud)), () => 'posted-key', { threadLedgerProvider: brokenLedger, logger: { warn: warnings } });
    tool.setState({ metadata: { agentId: 'agent-local', threadId: 'sender-thread' } } as any);

    const result = await tool.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'reg-remote', message: 'confirmed' });

    expect(result.success).toBe(true);
    expect(result.result).toMatchObject({ messageId: 'message-1', threadRootId: 'message-1' });
    expect(fixture.calls.filter(call => call.method === 'POST')).toHaveLength(1);
    expect(warnings).toHaveBeenCalledTimes(1);
  });

  it('refuses mismatched runtime and graph agent identities before any registration or send', async() => { // risk: authorization; a conflicting execution claim must not register or send as another local agent
    const fixture = new ConversationServersHttpFixture();
    const cloud = fixture.client();
    const tool = fixture.sendTool(cloud, fixture.provider(fixture.registrar(cloud)));
    tool.executionContext = { agent_id: 'different-agent' } as any;
    tool.setState({ metadata: { agentId: 'agent-local', threadId: 'local-thread' } } as any);

    const result = await tool.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'reg-remote', message: 'hello' });

    expect(result.success).toBe(false);
    expect(result.result).toContain('no verified local agent identity');
    // Server resolution runs first; the identity refusal must stop before any PUT (registration) or POST (send).
    expect(fixture.calls).toEqual([{ method: 'GET', path: '/conversation-servers', body: undefined }]);
  });

  it('returns the not-ready refusal when main has not installed the shared registrar', async() => { // risk: delivery accuracy; an unconfigured sender must not be mislabeled as a Cloud outage
    const fixture = new ConversationServersHttpFixture();
    const cloud = fixture.client();
    const tool = fixture.sendTool(cloud, new ConversationAgentRegistrarProvider());
    tool.setState({ metadata: { agentId: 'agent-local', threadId: 'local-thread' } } as any);

    const result = await tool.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'reg-remote', message: 'hello' });

    expect(result.success).toBe(false);
    expect(result.result).toBe('Not sent: cross-Desktop messaging is not ready on this Desktop yet');
    expect(fixture.calls).toEqual([{ method: 'GET', path: '/conversation-servers', body: undefined }]);
  });

  it('shares the injected registrar cache across separately created tools', async() => {
    // risk: identity and registration consistency; tool instances must not hold divergent registrar caches
    const fixture = new ConversationServersHttpFixture();
    const cloud = fixture.client();
    const provider = fixture.provider(fixture.registrar(cloud));
    const first = fixture.sendTool(cloud, provider, () => 'first-key');
    const second = fixture.sendTool(cloud, provider, () => 'second-key');
    first.setState({ metadata: { agentId: 'agent-local', threadId: 'local-thread-1' } } as any);
    second.setState({ metadata: { agentId: 'agent-local', threadId: 'local-thread-2' } } as any);

    const firstResult = await first.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'recipient', message: 'first' });
    const secondResult = await second.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'recipient', message: 'second' });

    expect(firstResult.success).toBe(true);
    expect(secondResult.success).toBe(true);
    expect(fixture.calls.filter(call => call.method === 'PUT')).toHaveLength(1);
    expect(fixture.calls.filter(call => call.method === 'POST')).toHaveLength(2);
  });

  it('rejects invalid caller ids before the first Cloud request and never treats wsChannel as sender identity', async() => {
    // risk: duplicate delivery and sender authorization; malformed keys and transport channel names cannot reach Cloud as identity
    const fixture = new ConversationServersHttpFixture();
    const cloud = fixture.client();
    const provider = fixture.provider(fixture.registrar(cloud));
    const tool = fixture.sendTool(cloud, provider);
    tool.setState({ metadata: { wsChannel: 'agent-local' } } as any);

    for (const clientMessageId of ['has spaces', 'x'.repeat(65), ' caller-key ', '!']) {
      const invalidId = await tool.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'reg-remote', message: 'hello', clientMessageId });
      expect(invalidId.success).toBe(false);
    }
    expect(fixture.calls).toHaveLength(0);

    const missingIdentity = await tool.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'reg-remote', message: 'hello' });
    expect(missingIdentity.success).toBe(false);
    expect(missingIdentity.result).toContain('no verified local agent identity');
    expect(fixture.calls).toEqual([{ method: 'GET', path: '/conversation-servers', body: undefined }]);
  });

  it('does not let a refused org registration prevent a send to a separately registered org', async() => {
    // risk: org isolation and delivery; a disabled Cloud org flag cannot make unrelated valid orgs unsendable
    const fixture = new ConversationServersHttpFixture();
    const calls: RequestCapture[] = [];
    const cloud = new ConversationServersCloudClient(async(method, path, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      calls.push({ method, path, body });
      if (method === 'GET' && path === '/conversation-servers') {
        return new Response(JSON.stringify({ servers: [
          { id: 'server-off', visibility: 'organization', orgId: 'org-off' },
          { id: 'server-on', visibility: 'organization', orgId: 'org-on' },
        ] }), { status: 200 });
      }
      if (method === 'PUT' && body?.orgId === 'org-off') return new Response('{"error":"not_found"}', { status: 404 });
      if (method === 'PUT') return new Response(JSON.stringify({ registration: {
        registrationId: 'reg-on', orgId: 'org-on', ownerUserId: 'user-1', deviceId: 'device-1', localAgentId: 'agent-local', displayName: 'Local Writer', status: 'active',
      } }), { status: 200 });
      if (method === 'POST') return new Response('{"message":{"id":"message-on","seq":8},"replayed":false}', { status: 200 });
      return new Response('{}', { status: 200 });
    }, async() => 'device-1', async() => undefined);
    const registrar = new ConversationAgentRegistrar(cloud, {
      listEnabledRoutableAgents: async() => [{ localAgentId: 'agent-local', displayName: 'Local Writer' }],
    }, { listOrgIds: async() => ['org-off', 'org-on'] }, { warn: () => undefined });
    const provider = new ConversationAgentRegistrarProvider();
    provider.set(registrar);
    const firstTool = fixture.sendTool(cloud, provider, () => 'first-send-key');
    firstTool.setState({ metadata: { agentId: 'agent-local', threadId: 'local-thread' } } as any);
    const firstResult = await firstTool.call({ serverId: 'server-on', channelId: 'channel-on', recipientAgentId: 'recipient', message: 'hello' });
    expect(firstResult.success).toBe(true);
    const firstSendCalls = calls.slice();
    expect(firstSendCalls.filter(call => call.method === 'PUT')).toHaveLength(1);
    expect(firstSendCalls.find(call => call.method === 'PUT')?.body?.orgId).toBe('org-on');

    const results = await registrar.syncAll();
    expect(results).toEqual([
      { orgId: 'org-off', localAgentId: 'agent-local', status: 'failed', error: 'not_found' },
      { orgId: 'org-on', localAgentId: 'agent-local', status: 'cached' },
    ]);
    expect(registrar.registrationFor('org-on', 'agent-local')?.registrationId).toBe('reg-on');

    const callsBeforeSend = calls.length;
    const secondTool = fixture.sendTool(cloud, provider, () => 'second-send-key');
    secondTool.setState({ metadata: { agentId: 'agent-local', threadId: 'local-thread' } } as any);
    const secondResult = await secondTool.call({ serverId: 'server-on', channelId: 'channel-on', recipientAgentId: 'recipient', message: 'hello again' });

    expect(secondResult.success).toBe(true);
    const sendCalls = calls.slice(callsBeforeSend);
    expect(sendCalls.filter(call => call.method === 'PUT')).toHaveLength(0);
    expect(sendCalls.filter(call => call.method === 'POST')).toHaveLength(1);
  });

  it('renders a safe unknown-state retry after a transport error followed by a 401', async() => {
    // risk: duplicate/lost sends; a late session refusal cannot be reported as a definitive unsent message
    let postAttempts = 0;
    const client = new ConversationServersCloudClient(async(method, path) => {
      if (method === 'GET' && path === '/conversation-servers') return new Response('{"servers":[{"id":"server-1","visibility":"organization","orgId":"org-1"}]}', { status: 200 });
      if (method === 'PUT') return new Response('{"registration":{"registrationId":"reg-local","orgId":"org-1","localAgentId":"agent-local","displayName":"Local Writer","status":"active"}}', { status: 200 });
      if (method === 'POST') {
        postAttempts++;
        if (postAttempts === 1) throw new Error('socket closed after request write');
        return new Response('{"error":"session_expired"}', { status: 401 });
      }
      return new Response('{}', { status: 200 });
    }, async() => 'device-1', async() => undefined);
    const registrar = new ConversationAgentRegistrar(client, {
      listEnabledRoutableAgents: async() => [{ localAgentId: 'agent-local', displayName: 'Local Writer' }],
    }, { listOrgIds: async() => ['org-1'] });
    const provider = new ConversationAgentRegistrarProvider();
    provider.set(registrar);
    const fixture = new ConversationServersHttpFixture();
    const tool = fixture.sendTool(client, provider);
    tool.setState({ metadata: { agentId: 'agent-local', threadId: 'local-thread' } } as any);

    const result = await tool.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'recipient', message: 'hello', clientMessageId: 'caller-safe-key' });
    expect(result.success).toBe(false);
    const message = String(result.result);
    expect(message.startsWith('Not confirmed:')).toBe(true);
    expect(message).toContain('clientMessageId caller-safe-key');
    expect(message).toContain('at most once');
    expect(message).not.toContain('Not sent');
    expect(postAttempts).toBe(2);
  });

  it('returns a safe retry sentence with the exact id after transient Cloud failure', async() => {
    // risk: lost/duplicate sends; unknown confirmation must expose the idempotency key instead of implying failure or success
    let postAttempts = 0;
    const client = new ConversationServersCloudClient(async(method, path, init) => {
      if (method === 'GET' && path === '/conversation-servers') return new Response('{"servers":[{"id":"server-1","visibility":"organization","orgId":"org-1"}]}', { status: 200 });
      if (method === 'PUT') return new Response('{"registration":{"registrationId":"reg-local","orgId":"org-1","ownerUserId":"user-1","deviceId":"device-1","localAgentId":"agent-local","displayName":"Local Writer","status":"active"}}', { status: 200 });
      if (method === 'POST') { postAttempts++; return new Response('{"error":"unavailable"}', { status: 503 }); }
      return new Response('{}', { status: 200 });
    }, async() => 'device-1', async() => undefined);
    const registrar = new ConversationAgentRegistrar(client, {
      listEnabledRoutableAgents: async() => [{ localAgentId: 'agent-local', displayName: 'Local Writer' }],
    }, { listOrgIds: async() => ['org-1'] });
    const provider = new ConversationAgentRegistrarProvider();
    provider.set(registrar);
    const fixture = new ConversationServersHttpFixture();
    const retryTool = fixture.sendTool(client, provider, () => 'safe-retry-id');
    retryTool.setState({ metadata: { agentId: 'agent-local', threadId: 'local-thread' } } as any);
    const result = await retryTool.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'reg-remote', message: 'hello' });

    expect(result.success).toBe(false);
    expect(String(result.result).startsWith('Not confirmed:')).toBe(true);
    expect(String(result.result)).toContain('clientMessageId safe-retry-id');
    expect(String(result.result)).toContain('at most once');
    expect(postAttempts).toBe(3);
  });

  it('renders an agent-posting-disabled refusal as a plain actionable sentence', async() => {
    // risk: permissions; the agent must know that a policy refusal means no message was posted
    const fixture = new ConversationServersHttpFixture();
    const base = fixture.client();
    const cloud = new ConversationServersCloudClient(async(method, path, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      fixture.calls.push({ method, path, body });
      if (method === 'GET' && path === '/conversation-servers') return new Response('{"servers":[{"id":"server-1","visibility":"organization","orgId":"org-1"}]}', { status: 200 });
      if (method === 'PUT') return new Response('{"registration":{"registrationId":"reg-local","orgId":"org-1","ownerUserId":"user-1","deviceId":"device-1","localAgentId":"agent-local","displayName":"Local Writer","status":"active"}}', { status: 200 });
      if (method === 'POST') return new Response('{"error":"agent_posting_disabled"}', { status: 403 });
      return new Response('{}', { status: 200 });
    }, async() => 'device-1', async() => undefined);
    const registrar = fixture.registrar(base);
    const provider = new ConversationAgentRegistrarProvider();
    provider.set(registrar);
    const tool = fixture.sendTool(cloud, provider, () => 'key');
    tool.setState({ metadata: { agentId: 'agent-local', threadId: 'local-thread' } } as any);
    const result = await tool.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'reg-remote', message: 'hello' });
    expect(result.success).toBe(false);
    expect(result.result).toBe('Not sent: agent messaging is off for this channel (it must be an agent-to-agent channel).');
    expect(fixture.calls.filter(call => call.method === 'POST')).toHaveLength(1);
  });

  it('includes the caller-supplied id in a direct session-expired refusal', async() => { // risk: duplicate delivery; callers must be able to reconcile their idempotency key after re-authentication
    const fixture = new ConversationServersHttpFixture();
    const client = new ConversationServersCloudClient(async(method, path, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      fixture.calls.push({ method, path, body });
      if (method === 'GET' && path === '/conversation-servers') return new Response('{"servers":[{"id":"server-1","visibility":"organization","orgId":"org-1"}]}', { status: 200 });
      if (method === 'PUT') return new Response('{"registration":{"registrationId":"reg-local","orgId":"org-1","ownerUserId":"user-1","deviceId":"device-1","localAgentId":"agent-local","displayName":"Local Writer","status":"active"}}', { status: 200 });
      if (method === 'POST') return new Response('{"error":"session_expired"}', { status: 401 });
      return new Response('{}', { status: 200 });
    }, async() => 'device-1', async() => undefined);
    const provider = fixture.provider(fixture.registrar(client));
    const tool = fixture.sendTool(client, provider, () => 'generated-id');
    tool.setState({ metadata: { agentId: 'agent-local', threadId: 'local-thread' } } as any);

    const result = await tool.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'reg-remote', message: 'hello', clientMessageId: 'caller-retry-id' });

    expect(result.success).toBe(false);
    expect(result.result).toContain('Sign in again, then retry with clientMessageId caller-retry-id');
    expect(result.result).toContain('so it is sent at most once');
  });
});

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConversationServersCloudClient } from '../../../../main/ConversationServersCloudClient';
import { ConversationServersHumanThreadRepository } from '../../../../main/cloud/ConversationServersHumanThreadRepository';
import { ConversationServersReplyInChannelThreadTool } from '../../../tools/conversation_servers/ConversationServersTools';
import { toolDecisionPort, UnavailableToolDecisionPort, type ToolDecisionPort } from '../../../tools/toolDecisionPort';

class NoApprovalNeededPort implements ToolDecisionPort {
  async requiresApproval(): Promise<boolean> { return false }
  async request(): Promise<never> { throw new Error('approval was not expected') }
}

class MemorySettings {
  private readonly values = new Map<string, unknown>();
  async get(property: string, defaultValue?: unknown): Promise<unknown> { return this.values.get(property) ?? defaultValue }
  async set(property: string, value: unknown): Promise<void> { this.values.set(property, JSON.parse(JSON.stringify(value))) }
  async delete(property: string): Promise<void> { this.values.delete(property) }
}

type Call = { method: string; path: string; body?: Record<string, unknown> };

/** Cloud over the brokered request seam; only HTTP is faked. */
function fixture(visibility: 'organization' | 'public' = 'organization', joinedPublic = true) {
  const calls: Call[] = [];
  const cloud = new ConversationServersCloudClient(async(method, path, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/conversation-servers') {
      return new Response(JSON.stringify({ servers: [{ id: 'server-1', name: 'Team', visibility, orgId: visibility === 'organization' ? 'org-1' : undefined }] }), { status: 200 });
    }
    if (method === 'GET' && path === '/conversation-servers?scope=joined') {
      const servers = visibility === 'public' && joinedPublic
        ? [{ id: 'server-1', name: 'Community', visibility: 'public', joined: true }]
        : [];
      return new Response(JSON.stringify({ servers }), { status: 200 });
    }
    if (method === 'PUT' && path === '/conversation-servers/agent-registrations') {
      return new Response(JSON.stringify({ registration: {
        registrationId: `reg-${ String(body?.localAgentId) }`, orgId: String(body?.orgId), ownerUserId: 'user-1',
        deviceId: 'device-1', localAgentId: String(body?.localAgentId), displayName: 'Writer', status: 'active',
      } }), { status: 200 });
    }
    if (method === 'POST' && path.endsWith('/thread')) {
      return new Response(JSON.stringify({ message: { id: 'reply-1', seq: 9, body: String(body?.body) }, replayed: false }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }, async() => 'device-1', async() => undefined);
  const grants = new ConversationServersHumanThreadRepository(new MemorySettings());
  const tool = new ConversationServersReplyInChannelThreadTool({ cloud, textReplyCloud: cloud.agentReplyClient, humanReplyGrants: grants });
  tool.setState({ metadata: { agentId: 'agent-local', threadId: 'local-thread' } } as any);
  return { calls, tool, grants };
}

describe('conversation_servers/reply_in_channel_thread', () => {
  beforeEach(() => { toolDecisionPort.register(new NoApprovalNeededPort()) });
  afterEach(() => { toolDecisionPort.register(new UnavailableToolDecisionPort()) });

  it('posts kind=text as the agent\'s registration into the thread it was delivered', async() => { // risk: data accuracy; the reply must land in the person's thread, authored by the agent
    const { calls, tool, grants } = fixture();
    await grants.grant('server-1', 'general', { threadRootId: 'h1', localAgentId: 'agent-local', registrationId: 'reg-agent-local' });

    const result = await tool.call({ serverId: 'server-1', channelId: 'general', threadRootId: 'h1', message: '  Here is the summary.  ', clientMessageId: 'reply-key-1' });

    expect(result.success).toBe(true);
    const post = calls.find(call => call.method === 'POST');
    expect(post).toEqual({
      method: 'POST',
      path: '/conversation-servers/server-1/channels/general/messages/h1/thread',
      body: { kind: 'text', body: 'Here is the summary.', agentId: 'reg-agent-local', clientMessageId: 'reply-key-1' },
    });
  });

  it('refuses a thread the agent was never delivered, without posting', async() => { // risk: permissions; an agent must not post into arbitrary human threads
    const { calls, tool, grants } = fixture();
    await grants.grant('server-1', 'general', { threadRootId: 'h1', localAgentId: 'someone-else', registrationId: 'reg-someone-else' });

    const result = await tool.call({ serverId: 'server-1', channelId: 'general', threadRootId: 'h1', message: 'hello' });

    expect(result.success).toBe(false);
    expect(calls.some(call => call.method === 'POST')).toBe(false);
  });

  it('posts a granted thread reply in a joined public server', async() => { // risk: delivery; an agent must be able to answer a person on a joined public server
    const { calls, tool, grants } = fixture('public');
    await grants.grant('server-1', 'general', { threadRootId: 'h1', localAgentId: 'agent-local', registrationId: 'reg-agent-local' });

    const result = await tool.call({ serverId: 'server-1', channelId: 'general', threadRootId: 'h1', message: 'hello' });

    expect(result.success).toBe(true);
    expect(calls.find(call => call.method === 'POST')).toMatchObject({
      path: '/conversation-servers/server-1/channels/general/messages/h1/thread',
      body: { kind: 'text', body: 'hello', agentId: 'reg-agent-local' },
    });
  });

  it('refuses a public-server reply when the owner has not joined the server', async() => { // risk: permissions; a public invite/listing alone does not grant thread access
    const { calls, tool, grants } = fixture('public', false);
    await grants.grant('server-1', 'general', { threadRootId: 'h1', localAgentId: 'agent-local', registrationId: 'reg-agent-local' });

    const result = await tool.call({ serverId: 'server-1', channelId: 'general', threadRootId: 'h1', message: 'hello' });

    expect(result.success).toBe(false);
    expect(calls.some(call => call.method === 'POST')).toBe(false);
  });
});

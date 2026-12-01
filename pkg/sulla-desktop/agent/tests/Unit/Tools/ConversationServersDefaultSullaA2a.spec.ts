// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { A2A_DM_LEDGER_SERVER_ID } from '../../../../shared/conversationServerA2a';
import { ConversationServersCloudClient } from '../../../../main/ConversationServersCloudClient';
import { ConversationAgentRegistrar } from '../../../../main/cloud/ConversationAgentRegistrar';
import { ConversationAgentRegistrarProvider } from '../../../../main/cloud/ConversationAgentRegistrarProvider';
import { AgentDefinitionRoutableAgentSource, BuiltInSullaRoutableAgentSource } from '../../../../main/cloud/ConversationAgentRegistrarSources';
import { ConversationServersSendAgentMessageTool } from '../../../tools/conversation_servers/ConversationServersTools';
import { toolDecisionPort, UnavailableToolDecisionPort, type ToolDecisionPort } from '../../../tools/toolDecisionPort';
import { AgentDmToolHarness, FakeAgentDmsCloud } from './AgentDmsCloudFixture';

/** These specs cover DM behavior, not the approval gate: the human approval inbox counts as having allowed the call. */
class NoApprovalNeededPort implements ToolDecisionPort {
  async requiresApproval(): Promise<boolean> { return false }
  async request(): Promise<never> { throw new Error('approval was not expected') }
}

/** An iMac-like Desktop: enabled agent definitions exist, but none of them is `sulla`. */
const definitionsWithoutSulla = () => new AgentDefinitionRoutableAgentSource({
  list: async() => [{ slug: 'builder', name: 'Builder', enabled: true, status: 'production' }] as any,
});
const desktopAgents = () => new BuiltInSullaRoutableAgentSource(definitionsWithoutSulla());

describe('default Sulla chat agent messaging (AGENT-DMS-CONTRACT 2026-11-30 5:28 PM)', () => {
  beforeEach(() => { toolDecisionPort.register(new NoApprovalNeededPort()) });
  afterEach(() => { toolDecisionPort.register(new UnavailableToolDecisionPort()) });

  it('sends a DM from the default chat (graph sulla-desktop) as the built-in Sulla registration and binds the chat thread', async() => {
    // risk: availability of D2/D3; the default chat was refused because sulla-desktop never matched a registration
    const harness = new AgentDmToolHarness(new FakeAgentDmsCloud(), desktopAgents());

    const result = await harness.sendTool('sulla-desktop', 'default-chat-thread', 'sulla-desktop').call({ recipientAgentId: 'reg-bob', message: 'hello Bob' });

    expect(result.success).toBe(true);
    expect(result.result).toMatchObject({ messageId: 'msg-1', dmId: 'dm-1', orgId: 'org-1', threadRootId: 'msg-1' });
    const registrations = harness.cloud.calls.filter(call => call.method === 'PUT');
    expect(registrations).toHaveLength(1);
    expect(registrations[0].body).toEqual({ orgId: 'org-1', localAgentId: 'sulla', displayName: 'Sulla' });
    expect(harness.cloud.posts()).toHaveLength(1);
    expect(harness.cloud.posts()[0].body).toMatchObject({ agentId: 'reg-org-1-sulla', recipientAgentId: 'reg-bob', body: 'hello Bob' });
    // The reply comes back addressed to the `sulla` registration and must land in this same chat.
    await expect(harness.threadLedger.getOrCreateLocalThreadId(A2A_DM_LEDGER_SERVER_ID, 'dm-1', 'msg-1', 'sulla')).resolves.toBe('default-chat-thread');
  });

  it('still refuses the default chat when the built-in Sulla is not a routable agent (the pre-fix registrar source)', async() => {
    // risk: regression guard; proves the built-in source, not a looser sender check, is what lets the default chat send
    const harness = new AgentDmToolHarness(new FakeAgentDmsCloud(), definitionsWithoutSulla());

    const result = await harness.sendTool('sulla-desktop', 'default-chat-thread', 'sulla-desktop').call({ recipientAgentId: 'reg-bob', message: 'hello' });

    expect(result.success).toBe(false);
    expect(result.result).toBe('Not sent: this local agent is not registered for the recipient\'s organization.');
    expect(harness.cloud.posts()).toHaveLength(0);
  });

  it('accepts runtime id sulla for a sulla-desktop graph but refuses a runtime id of a different agent', async() => {
    // risk: authorization; the mapping must not let one local agent send under another agent's identity
    const harness = new AgentDmToolHarness(new FakeAgentDmsCloud(), desktopAgents());

    const sameAgent = await harness.sendTool('sulla-desktop', 'default-chat-thread', 'sulla').call({ recipientAgentId: 'reg-bob', message: 'one' });
    expect(sameAgent.success).toBe(true);
    expect(harness.cloud.posts()[0].body).toMatchObject({ agentId: 'reg-org-1-sulla' });

    harness.cloud.calls.length = 0;
    const spoof = await harness.sendTool('sulla-desktop', 'default-chat-thread', 'builder').call({ recipientAgentId: 'reg-bob', message: 'two' });
    expect(spoof.success).toBe(false);
    expect(spoof.result).toBe('Not sent: the calling agent has no verified local agent identity.');
    expect(harness.cloud.calls).toHaveLength(0);
  });

  it('marks only this Desktop\'s Sulla row as isMe for the default chat, not another person\'s Sulla or another local agent', async() => {
    // risk: data accuracy; the default chat must recognise itself so it never DMs itself, and must not claim a remote Sulla
    const harness = new AgentDmToolHarness(new FakeAgentDmsCloud(), desktopAgents());
    await harness.sendTool('sulla-desktop', 'default-chat-thread', 'sulla-desktop').call({ recipientAgentId: 'reg-bob', message: 'hi' });
    await harness.sendTool('builder', 'builder-thread', 'builder').call({ recipientAgentId: 'reg-bob', message: 'hi' });

    const fromDefaultChat = await harness.listTool('sulla-desktop').call({ orgId: 'org-1' });
    type Groups = { groups: Array<{ agents: Array<{ registrationId: string; isMe: boolean }> }> };
    const rows = (fromDefaultChat.result as Groups).groups.flatMap(group => group.agents);
    expect(rows.filter(row => row.isMe).map(row => row.registrationId)).toEqual(['reg-org-1-sulla']);
    expect(rows.find(row => row.registrationId === 'reg-bob')?.isMe).toBe(false);

    const fromBuilder = await harness.listTool('builder').call({ orgId: 'org-1' });
    const builderRows = (fromBuilder.result as Groups).groups.flatMap(group => group.agents);
    expect(builderRows.filter(row => row.isMe).map(row => row.registrationId)).toEqual(['reg-org-1-builder']);
  });

  it('leaves a non-Sulla agent unchanged: it sends as its own registration and binds under its own id', async() => {
    // risk: identity mix-up; the Sulla mapping must not capture other local agents
    const harness = new AgentDmToolHarness(new FakeAgentDmsCloud(), desktopAgents());

    const result = await harness.sendTool('builder', 'builder-thread', 'builder').call({ recipientAgentId: 'reg-bob', message: 'from builder' });

    expect(result.success).toBe(true);
    expect(harness.cloud.calls.find(call => call.method === 'PUT')?.body).toEqual({ orgId: 'org-1', localAgentId: 'builder', displayName: 'Builder' });
    expect(harness.cloud.posts()[0].body).toMatchObject({ agentId: 'reg-org-1-builder' });
    await expect(harness.threadLedger.getOrCreateLocalThreadId(A2A_DM_LEDGER_SERVER_ID, 'dm-1', 'msg-1', 'builder')).resolves.toBe('builder-thread');
  });

  it('sends a v1 channel A2A message from the default chat as the Sulla registration', async() => {
    // risk: v1 regression; channel sends share the caller identity and must use the same Sulla registration
    const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
    const cloud = new ConversationServersCloudClient(async(method, path, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      calls.push({ method, path, body });
      if (method === 'GET' && path === '/conversation-servers') {
        return new Response(JSON.stringify({ servers: [{ id: 'server-1', name: 'Team', visibility: 'organization', orgId: 'org-1' }] }), { status: 200 });
      }
      if (method === 'PUT') {
        return new Response(JSON.stringify({ registration: {
          registrationId: `reg-${ String(body?.localAgentId) }`, orgId: String(body?.orgId), ownerUserId: 'user-1', deviceId: 'device-1',
          localAgentId: String(body?.localAgentId), displayName: String(body?.displayName), status: 'active',
        } }), { status: 200 });
      }
      if (method === 'POST') return new Response(JSON.stringify({ message: { id: 'message-1', seq: 3, body: String(body?.body) }, replayed: false }), { status: 200 });
      return new Response('{}', { status: 404 });
    }, async() => 'device-1', async() => undefined);
    const harness = new AgentDmToolHarness();
    const registrarProvider = new ConversationAgentRegistrarProvider();
    registrarProvider.set(new ConversationAgentRegistrar(cloud, desktopAgents(), { listOrgIds: async() => ['org-1'] }, { warn: () => undefined }));
    const tool = new ConversationServersSendAgentMessageTool({ cloud, registrarProvider, threadLedgerProvider: harness.threadLedgerProvider, uuid: () => 'key-1' });
    tool.executionContext = { agent_id: 'sulla-desktop' } as any;
    tool.setState({ metadata: { agentId: 'sulla-desktop', threadId: 'default-chat-thread' } } as any);

    const result = await tool.call({ serverId: 'server-1', channelId: 'channel-1', recipientAgentId: 'reg-remote', message: 'channel hello' });

    expect(result.success).toBe(true);
    expect(calls.find(call => call.method === 'PUT')?.body).toEqual({ orgId: 'org-1', localAgentId: 'sulla', displayName: 'Sulla' });
    expect(calls.find(call => call.method === 'POST')?.body).toMatchObject({ kind: 'a2a', agentId: 'reg-sulla', recipientAgentId: 'reg-remote' });
    await expect(harness.threadLedger.getOrCreateLocalThreadId('server-1', 'channel-1', 'message-1', 'sulla')).resolves.toBe('default-chat-thread');
  });
});

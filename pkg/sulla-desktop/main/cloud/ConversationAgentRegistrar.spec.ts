// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { A2aCloudError, ConversationServersCloudClient } from '../ConversationServersCloudClient';
import { ConversationAgentRegistrar } from './ConversationAgentRegistrar';
import { ConversationAgentRegistrarProvider } from './ConversationAgentRegistrarProvider';

describe('ConversationAgentRegistrar', () => {
  it('warns once per sync when org memberships and/or routable agents are empty, with only counts', async() => { // risk: observability; empty source data must be distinguishable from a successful zero-registration run
    const warnings: string[] = [];
    let agents = [{ localAgentId: 'agent', displayName: 'Agent' }];
    let orgIds: string[] = [];
    const registrar = new ConversationAgentRegistrar({
      registerAgent: async() => { throw new Error('Registration should not be attempted without both inputs') },
      archiveAgent: async() => undefined,
    }, {
      listEnabledRoutableAgents: async() => agents,
    }, {
      listOrgIds: async() => orgIds,
    }, { warn: message => warnings.push(message) });

    await expect(registrar.syncAll()).resolves.toEqual([]);
    agents = [];
    orgIds = ['org-one'];
    await expect(registrar.syncAll()).resolves.toEqual([]);
    orgIds = [];
    await expect(registrar.syncAll()).resolves.toEqual([]);

    expect(warnings).toEqual([
      '[ConversationAgentRegistrar] Registration skipped: empty org memberships (orgs=0, agents=1)',
      '[ConversationAgentRegistrar] Registration skipped: empty routable agents (orgs=1, agents=0)',
      '[ConversationAgentRegistrar] Registration skipped: empty org memberships and routable agents (orgs=0, agents=0)',
    ]);
    expect(warnings.join('\n')).not.toMatch(/userId|email|token|owner@|@example/i);
  });

  it('isolates refused org registrations and logs each org refusal at warning level', async() => {
    // risk: org separation; a disabled org flag must not prevent other organization registrations from completing
    const calls: Array<{ method: string; path: string }> = [];
    const warnings: string[] = [];
    const client = new ConversationServersCloudClient(async(method, path, init) => {
      calls.push({ method, path });
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      if (body.orgId === 'org-disabled') return new Response('{"error":"not_found"}', { status: 404 });
      return new Response(JSON.stringify({ registration: {
        registrationId: `${ body.orgId }::${ body.localAgentId }`, orgId: body.orgId, ownerUserId: 'user-1', deviceId: 'device-1',
        localAgentId: body.localAgentId, displayName: body.displayName, status: 'active',
      } }), { status: 200 });
    }, async() => 'device-1', async() => undefined);
    const registrar = new ConversationAgentRegistrar(client, {
      listEnabledRoutableAgents: async() => [{ localAgentId: 'agent-1', displayName: 'Agent One' }],
    }, { listOrgIds: async() => ['org-disabled', 'org-enabled'] }, {
      warn: message => warnings.push(message),
    });

    const results = await registrar.syncAll();
    expect(results).toEqual([
      { orgId: 'org-disabled', localAgentId: 'agent-1', status: 'failed', error: 'not_found' },
      { orgId: 'org-enabled', localAgentId: 'agent-1', status: 'registered' },
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('org=org-disabled');
    expect(warnings[0]).toContain('agent=agent-1');
    expect(warnings[0]).toContain('not_found');
    expect(warnings[0]).toContain('HTTP 404');
    expect(registrar.registrationFor('org-disabled', 'agent-1')).toBeNull();
    expect(registrar.registrationFor('org-enabled', 'agent-1')?.registrationId).toBe('org-enabled::agent-1');
    expect(registrar.isReady()).toBe(true);
    expect(await registrar.lookup('org-enabled::agent-1')).toEqual({ status: 'mine', localAgentId: 'agent-1' });
    expect(calls).toEqual([
      { method: 'PUT', path: '/conversation-servers/agent-registrations' },
      { method: 'PUT', path: '/conversation-servers/agent-registrations' },
    ]);
  });

  it('caches registrations per organization and local agent, reuses them on sync, and removes stale lookup entries', async() => {
    // risk: authorization/identity isolation; only current local agents in current orgs may be addressed as local recipients
    const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
    const client = new ConversationServersCloudClient(async(method, path, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      calls.push({ method, path, body });
      if (method === 'PUT') {
        const orgId = String(body?.orgId);
        const localAgentId = String(body?.localAgentId);
        return new Response(JSON.stringify({ registration: {
          registrationId: `${ orgId }::${ localAgentId }`, orgId, ownerUserId: 'user-1', deviceId: 'device-1', localAgentId,
          displayName: String(body?.displayName), status: 'active',
        } }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    }, async() => 'device-1', async() => undefined);

    let agents = [
      { localAgentId: 'agent-1', displayName: 'Agent One' },
      { localAgentId: 'agent-2', displayName: 'Agent Two' },
    ];
    let orgIds = ['org-1', 'org-2'];
    const registrar = new ConversationAgentRegistrar(client, {
      listEnabledRoutableAgents: async() => agents,
    }, {
      listOrgIds: async() => orgIds,
    });

    await registrar.syncAll();
    await registrar.syncAll();
    expect(calls.filter(call => call.method === 'PUT')).toHaveLength(4);
    expect(registrar.registrationFor('org-1', 'agent-1')).toMatchObject({ registrationId: 'org-1::agent-1' });
    expect(registrar.registrationFor('org-2', 'agent-1')).toMatchObject({ registrationId: 'org-2::agent-1' });
    expect(registrar.localAgentForRegistration('org-1::agent-2')).toEqual({ orgId: 'org-1', localAgentId: 'agent-2' });
    expect(registrar.isLocalRegistration('org-2::agent-2')).toBe(true);

    agents = [{ localAgentId: 'agent-1', displayName: 'Agent One' }];
    orgIds = ['org-2'];
    await registrar.syncAll();
    expect(registrar.registrationFor('org-1', 'agent-1')).toBeNull();
    expect(registrar.localAgentForRegistration('org-1::agent-2')).toBeNull();
    expect(registrar.isLocalRegistration('org-2::agent-1')).toBe(true);
    expect(calls.filter(call => call.method === 'DELETE').map(call => call.path)).toEqual([
      '/conversation-servers/agent-registrations/org-1%3A%3Aagent-1',
      '/conversation-servers/agent-registrations/org-1%3A%3Aagent-2',
      '/conversation-servers/agent-registrations/org-2%3A%3Aagent-2',
    ]);
  });

  it('updates a Cloud label when an enabled local agent is renamed without changing its pair identity', async() => {
    // risk: data accuracy; names shown to remote senders must match the current enabled local agent label
    const labels: string[] = [];
    const client = new ConversationServersCloudClient(async(_method, _path, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      labels.push(body.displayName);
      return new Response(JSON.stringify({ registration: {
        registrationId: 'stable-registration', orgId: body.orgId, ownerUserId: 'user-1', deviceId: 'device-1',
        localAgentId: body.localAgentId, displayName: body.displayName, status: 'active',
      } }), { status: 200 });
    }, async() => 'device-1', async() => undefined);
    let displayName = 'Before';
    const registrar = new ConversationAgentRegistrar(client, {
      listEnabledRoutableAgents: async() => [{ localAgentId: 'agent', displayName }],
    }, { listOrgIds: async() => ['org'] });

    await registrar.syncAll();
    displayName = 'After';
    await registrar.syncAll();
    expect(labels).toEqual(['Before', 'After']);
    expect(registrar.registrationFor('org', 'agent')).toMatchObject({ registrationId: 'stable-registration', displayName: 'After' });
  });

  it('keeps registration lookup indeterminate for transient failures in the initial snapshot', async() => { // risk: tenant isolation; a partial inventory must not classify an unregistered local recipient as remote or another Desktop's
    let failAgentTwo = true;
    const registrar = new ConversationAgentRegistrar({
      registerAgent: async(orgId, localAgentId, displayName) => {
        if (localAgentId === 'agent-2' && failAgentTwo) throw new Error('temporary Cloud failure');
        return { registrationId: `${ orgId }::${ localAgentId }`, orgId, ownerUserId: 'user', deviceId: 'device', localAgentId, displayName, status: 'active' };
      },
      archiveAgent: async() => undefined,
    }, {
      listEnabledRoutableAgents: async() => [
        { localAgentId: 'agent-1', displayName: 'Agent One' },
        { localAgentId: 'agent-2', displayName: 'Agent Two' },
      ],
    }, { listOrgIds: async() => ['org'] });

    await registrar.syncAll();
    expect(await registrar.lookup('org::agent-1')).toEqual({ status: 'not_ready' });
    expect(await registrar.lookup('unknown-registration')).toEqual({ status: 'not_ready' });

    failAgentTwo = false;
    await registrar.syncAll();
    expect(await registrar.lookup('org::agent-1')).toEqual({ status: 'mine', localAgentId: 'agent-1' });
    expect(await registrar.lookup('unknown-registration')).toEqual({ status: 'not_mine' });
  });

  it.each([401, 429, 503])('keeps transient HTTP %i registration failures unresolved', async(httpStatus) => { // risk: tenant isolation; auth/rate/server failures must not classify unknown registrations as remote
    const registrar = new ConversationAgentRegistrar({
      registerAgent: async() => { throw new A2aCloudError('unknown', httpStatus) },
      archiveAgent: async() => undefined,
    }, { listEnabledRoutableAgents: async() => [{ localAgentId: 'agent', displayName: 'Agent' }] }, { listOrgIds: async() => ['org'] });

    await registrar.syncAll();

    expect(registrar.isReady()).toBe(false);
    expect(await registrar.lookup('not-known')).toEqual({ status: 'not_ready' });
  });

  it('logs each definitive 403 registration refusal with its org and Cloud reason', async() => { // risk: org isolation; a forbidden pair must not stall recipients in another authorized scope or hide why it was refused
    const warnings: string[] = [];
    const registrar = new ConversationAgentRegistrar({
      registerAgent: async() => { throw new A2aCloudError('agent_not_owned', 403) },
      archiveAgent: async() => undefined,
    }, { listEnabledRoutableAgents: async() => [{ localAgentId: 'agent', displayName: 'Agent' }] }, { listOrgIds: async() => ['org'] }, {
      warn: message => warnings.push(message),
    });

    await registrar.syncAll();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('org=org');
    expect(warnings[0]).toContain('agent=agent');
    expect(warnings[0]).toContain('agent_not_owned');
    expect(warnings[0]).toContain('HTTP 403');
    expect(registrar.isReady()).toBe(true);
    expect(await registrar.lookup('not-known')).toEqual({ status: 'not_mine' });
  });

  it('keeps the last good local-registration snapshot readable during a failed refresh', async() => { // risk: authorization and delivery; transient Cloud outages must not turn a valid local recipient into an indeterminate identity
    let fail = false;
    let displayName = 'Agent';
    let registerCalls = 0;
    let refreshStarted!: () => void;
    let releaseRefresh!: () => void;
    const started = new Promise<void>(resolve => { refreshStarted = resolve });
    const gate = new Promise<void>(resolve => { releaseRefresh = resolve });
    const registrar = new ConversationAgentRegistrar({
      registerAgent: async(orgId, localAgentId, displayName) => {
        registerCalls++;
        if (fail) { refreshStarted(); await gate; throw new Error('temporary Cloud failure') }
        return { registrationId: `${ orgId }::${ localAgentId }`, orgId, ownerUserId: 'user', deviceId: 'device', localAgentId, displayName, status: 'active' };
      },
      archiveAgent: async() => undefined,
    }, { listEnabledRoutableAgents: async() => [{ localAgentId: 'agent', displayName }] }, { listOrgIds: async() => ['org'] });

    await registrar.syncAll();
    fail = true;
    displayName = 'Renamed Agent';
    const refreshing = registrar.syncAll();
    await started;
    expect(registerCalls).toBe(2);
    expect(registrar.isReady()).toBe(true);
    expect(await registrar.lookup('org::agent')).toEqual({ status: 'mine', localAgentId: 'agent' });
    releaseRefresh();
    await refreshing;
    expect(registrar.isReady()).toBe(true);
    expect(await registrar.lookup('org::agent')).toEqual({ status: 'mine', localAgentId: 'agent' });
  });

  it('serializes syncAll archival and ensureRegistration so a sender created during sync is not archived', async() => { // risk: permissions and delivery; a concurrent inventory refresh must not archive a registration used by an in-flight send
    let orgIds = ['org-old'];
    let archiveStarted!: () => void;
    let releaseArchive!: () => void;
    const archiveEntered = new Promise<void>(resolve => { archiveStarted = resolve });
    const archiveGate = new Promise<void>(resolve => { releaseArchive = resolve });
    let holdArchive = false;
    const calls: string[] = [];
    const registrar = new ConversationAgentRegistrar({
      registerAgent: async(orgId, localAgentId, displayName) => {
        calls.push(`register:${ orgId }:${ localAgentId }`);
        return { registrationId: `${ orgId }::${ localAgentId }`, orgId, ownerUserId: 'user', deviceId: 'device', localAgentId, displayName, status: 'active' };
      },
      archiveAgent: async(registrationId) => {
        calls.push(`archive:${ registrationId }`);
        if (holdArchive) { archiveStarted(); await archiveGate }
      },
    }, {
      listEnabledRoutableAgents: async() => [{ localAgentId: 'sender', displayName: 'Sender' }],
    }, { listOrgIds: async() => orgIds });

    await registrar.syncAll();
    orgIds = [];
    holdArchive = true;
    const sync = registrar.syncAll();
    await archiveEntered;
    const ensure = registrar.ensureRegistration('org-new', 'sender');
    expect(calls).not.toContain('register:org-new:sender');
    releaseArchive();
    const [, registration] = await Promise.all([sync, ensure]);

    expect(registration?.registrationId).toBe('org-new::sender');
    expect(calls).toContain('archive:org-old::sender');
    expect(calls).not.toContain('archive:org-new::sender');
    expect(registrar.registrationFor('org-new', 'sender')?.registrationId).toBe('org-new::sender');
  });

  it('allows only the first registrar instance to be installed in the shared provider', () => { // risk: identity divergence; tools and the listener must not silently capture different registrar caches
    const provider = new ConversationAgentRegistrarProvider();
    const source = { listEnabledRoutableAgents: async() => [] };
    const orgs = { listOrgIds: async() => [] };
    const first = new ConversationAgentRegistrar({ registerAgent: async() => { throw new Error('unused') }, archiveAgent: async() => undefined }, source, orgs);
    const second = new ConversationAgentRegistrar({ registerAgent: async() => { throw new Error('unused') }, archiveAgent: async() => undefined }, source, orgs);

    provider.set(first);
    provider.set(first);
    expect(() => provider.set(second)).toThrow('already configured');
    expect(provider.get()).toBe(first);
  });
});

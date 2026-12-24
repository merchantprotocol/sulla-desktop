// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../../utils/logging', () => ({ default: { perf: { log: () => undefined } } }));
vi.mock('../../../utils/agentLogger', () => ({ frontendGraphLogger: console }));

import { HeartbeatThreadIdentity } from '../../../services/HeartbeatThreadIdentity';

async function harness() {
  const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
  const { agentCompletionProvider } = await import('../../../app/Providers/AgentCompletionServiceProvider');
  const stored: any[] = [];
  vi.spyOn(agentCompletionProvider.heartbeatInbox, 'enqueueChannelMessage').mockImplementation(async entry => { stored.push(entry); return true; });
  const requestWake = vi.fn();
  const service = Object.create(BackendGraphWebSocketService.prototype) as any;
  service.heartbeatThreadIdentityInstance = new HeartbeatThreadIdentity();
  service.heartbeatWakeRequester = { requestWake };
  service.emitMessage = vi.fn();
  return { service, stored, requestWake };
}
// The normal (non-Heartbeat) path needs a fully wired service; here it may fail. What matters is that the
// Heartbeat singleton intercept did not swallow the message, so failures after that point are tolerated.
const settle = (p: Promise<unknown>) => p.catch(() => undefined);

afterEach(() => vi.restoreAllMocks());

// Story: Heartbeat's own child workers (channel 'heartbeat', their own thread) still receive agents/wait results, send_job_message and restart recovery
// Asked: 2026-12-23 · Source: Jonathon via PO brief (Heartbeat is a singleton) and the review finding that the channel-wide intercept swallowed child threads
// Catches: any of the five Heartbeat intercept sites matching on channel alone, so a child thread's message is queued into the singleton inbox and the child never gets it
describe('heartbeat intercept sites leave child threads alone', () => {
  const entry = { envelope: { kind: 'peer', body: 'hi', ids: { messageId: 'm1' } }, target: { channel: 'heartbeat', threadId: 'child-1' } };

  it('site 1 · remote A2A wake: child thread is not deferred to the singleton, the singleton is', async () => {
    const { service, requestWake } = await harness();
    expect(await service.wakeRemoteA2aEntry({ channel: 'heartbeat', threadId: 'heartbeat' }, entry, false)).toBe('deferred');
    requestWake.mockClear();
    await settle(service.wakeRemoteA2aEntry({ channel: 'heartbeat', threadId: 'child-1' }, entry, false));
    expect(requestWake).not.toHaveBeenCalled();
  });

  it('site 2 · standard inbox wake: child thread is not deferred to the singleton, the singleton is', async () => {
    const { service, requestWake } = await harness();
    expect(await service.wakeStandardInboxEntry({ channel: 'heartbeat', threadId: 'heartbeat' }, 'hi', entry)).toBe('deferred');
    requestWake.mockClear();
    await settle(service.wakeStandardInboxEntry({ channel: 'heartbeat', threadId: 'child-1' }, 'hi', entry));
    expect(requestWake).not.toHaveBeenCalled();
  });

  it('site 3 · agent_inbox_message: a peer message to a child thread goes to the normal agent inbox, not the Heartbeat inbox', async () => {
    const { service, stored, requestWake } = await harness();
    const envelope = { from: 'coding-manager', kind: 'peer', body: 'status?', ids: { messageId: 'm2' } };
    service.agentInbox = { receive: vi.fn(async () => 'queued') };
    service.inboxReceiverResolver = { resolve: vi.fn(async () => ({ channel: 'heartbeat', threadId: 'child-1', agentId: 'heartbeat' })) };
    await settle(service.handleChannelMessage('heartbeat', 'heartbeat', { type: 'agent_inbox_message', data: { envelope } }));
    expect(service.agentInbox.receive).toHaveBeenCalledWith({ envelope: expect.objectContaining({ body: 'status?', ids: expect.objectContaining({ messageId: 'm2' }) }), target: expect.objectContaining({ threadId: 'child-1' }) });
    expect(stored).toHaveLength(0);
    expect(requestWake).not.toHaveBeenCalled();

    service.inboxReceiverResolver.resolve = vi.fn(async () => ({ channel: 'heartbeat', threadId: 'heartbeat', agentId: 'heartbeat' }));
    await settle(service.handleChannelMessage('heartbeat', 'heartbeat', { type: 'agent_inbox_message', data: { envelope } }));
    expect(stored).toHaveLength(1);
    expect(requestWake).toHaveBeenCalledWith('channel-message');
  });

  it('site 4 · user_message / inject_message: a human message to a child thread is not queued into the singleton', async () => {
    const { service, stored, requestWake } = await harness();
    for (const type of ['user_message', 'inject_message']) {
      stored.length = 0;
      requestWake.mockClear();
      await settle(service.handleChannelMessage('heartbeat', 'heartbeat', { type, data: { content: 'hello', threadId: 'heartbeat' } }));
      expect(stored, `${ type } to the singleton must be queued (control)`).toHaveLength(1);
      stored.length = 0;
      requestWake.mockClear();
      await settle(service.handleChannelMessage('heartbeat', 'heartbeat', { type, data: { content: 'hello', threadId: 'child-1' } }));
      expect(stored, `${ type } to a child thread must not be queued`).toHaveLength(0);
      expect(requestWake).not.toHaveBeenCalled();
    }
  });

  it('site 5 · dispatchToAgent: a dispatch to a child thread does not enqueue into the singleton inbox', async () => {
    const { service, stored, requestWake } = await harness();
    expect(await service.dispatchToAgent('heartbeat', 'peer', 'to singleton', 'heartbeat')).toBe('accepted');
    expect(stored).toHaveLength(1);
    stored.length = 0;
    requestWake.mockClear();
    await settle(Promise.resolve().then(() => service.dispatchToAgent('heartbeat', 'peer', 'to child', 'child-1')));
    expect(stored).toHaveLength(0);
    expect(requestWake).not.toHaveBeenCalled();
  });
});

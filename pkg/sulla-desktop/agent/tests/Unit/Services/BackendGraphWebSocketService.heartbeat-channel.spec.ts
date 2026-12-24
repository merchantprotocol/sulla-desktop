// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../../utils/logging', () => ({ default: { perf: { log: () => undefined } } }));
vi.mock('../../../utils/agentLogger', () => ({ frontendGraphLogger: console }));

import { HeartbeatThreadIdentity } from '../../../services/HeartbeatThreadIdentity';

async function harness() {
  const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
  const { agentCompletionProvider } = await import('../../../app/Providers/AgentCompletionServiceProvider');
  const stored: any[] = [];
  const order: string[] = [];
  vi.spyOn(agentCompletionProvider.heartbeatInbox, 'enqueueChannelMessage').mockImplementation(async entry => {
    order.push('stored'); stored.push(entry); return true;
  });
  const requestWake = vi.fn((reason: string) => { order.push(`wake:${ reason }`); });
  const service = Object.create(BackendGraphWebSocketService.prototype) as any;
  // heartbeatThreadIdentity is a lazy getter over this backing field.
  service.heartbeatThreadIdentityInstance = new HeartbeatThreadIdentity();
  service.heartbeatWakeRequester = { requestWake };
  service.startGraph = vi.fn(() => { throw new Error('a Heartbeat message must not start its own graph'); });
  return { service, stored, order, requestWake, BackendGraphWebSocketService };
}

// Story: A message sent to <channel:heartbeat> reaches the one Heartbeat without starting a second instance, and is not lost
// Asked: 2026-12-23 · Source: Jonathon via PO brief (Heartbeat is a singleton, H1/H6)
// Catches: heartbeat-channel messages spawning their own graph run, or waking Heartbeat before they are stored
describe('heartbeat channel dispatch', () => {
  it('stores the message durably on the stable heartbeat thread, then requests a wake', async () => {
    const { service, stored, order, requestWake } = await harness();
    const receipt = await service.dispatchToAgent('heartbeat', 'peer', 'status please', 'heartbeat_1798066145734', undefined, undefined, undefined, { source: 'coding-manager' });
    expect(receipt).toBe('accepted');
    expect(stored).toHaveLength(1);
    expect(stored[0].target).toMatchObject({ channel: 'heartbeat', threadId: 'heartbeat' });
    expect(stored[0].envelope.body).toBe('status please');
    expect(order).toEqual(['stored', 'wake:channel-message']);
    expect(requestWake).toHaveBeenCalledTimes(1);
  });

  it('two messages produce two stored rows and wake requests, never a graph start', async () => {
    const { service, stored, requestWake } = await harness();
    await Promise.all([
      service.dispatchToAgent('heartbeat', 'peer', 'one'),
      service.dispatchToAgent('heartbeat', 'peer', 'two'),
    ]);
    expect(stored.map(entry => entry.envelope.body).sort()).toEqual(['one', 'two']);
    expect(requestWake).toHaveBeenCalledTimes(2);
    expect(service.startGraph).not.toHaveBeenCalled();
  });

  it('a delivery wake for a heartbeat inbox row is deferred to the leased run, not dispatched', async () => {
    const { service, requestWake } = await harness();
    const outcome = await service.wakeRemoteA2aEntry({ channel: 'heartbeat' }, { envelope: { kind: 'peer', ids: { messageId: 'm1' } }, target: { channel: 'heartbeat' } }, false);
    expect(outcome).toBe('deferred');
    expect(requestWake).toHaveBeenCalledWith('channel-message');
  });
});

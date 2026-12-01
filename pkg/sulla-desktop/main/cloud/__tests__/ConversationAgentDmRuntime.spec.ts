// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { ConversationAgentRegistrar } from '../ConversationAgentRegistrar';
import { ConversationAgentDmLiveEventBridge } from '../ConversationAgentDmLiveEventBridge';
import { ConversationServersA2aCompositeListener } from '../ConversationServersA2aCompositeListener';
import { ConversationServersA2aRuntime, type ConversationServersA2aRetryScheduler } from '../ConversationServersA2aRuntime';

class EventSources {
  private readonly connected = new Set<() => void | Promise<void>>();
  onChannelChanged(): () => void { return () => undefined }
  onServersChanged(): () => void { return () => undefined }
  notifyServersChanged(): void {}
  onRoutableAgentsChanged(): () => void { return () => undefined }
  onConnected(listener: () => void | Promise<void>): () => void {
    this.connected.add(listener);
    return () => this.connected.delete(listener);
  }
  async reconnect(): Promise<void> { for (const listener of this.connected) await listener() }
}

class RecordingRetryScheduler implements ConversationServersA2aRetryScheduler {
  readonly delays: number[] = [];
  schedule(_callback: () => void | Promise<void>, delayMs: number): { cancel(): void } {
    this.delays.push(delayMs);
    return { cancel: () => undefined };
  }
}

function side() {
  return {
    start: vi.fn(), stop: vi.fn(),
    onConnected: vi.fn(async() => undefined),
    onServersChanged: vi.fn(async() => undefined),
    onChannelChanged: vi.fn(async(_id: string) => undefined),
  };
}

function setup() {
  const channels = side();
  const dms = side();
  const events = new EventSources();
  const dmBridge = new ConversationAgentDmLiveEventBridge({ warn: vi.fn() });
  const retryScheduler = new RecordingRetryScheduler();
  let signedIn = true;
  const registrar = new ConversationAgentRegistrar({
    registerAgent: async(orgId, localAgentId, displayName) => ({ registrationId: 'reg-1', orgId, ownerUserId: 'user', deviceId: 'device', localAgentId, displayName, status: 'active' }),
    archiveAgent: async() => undefined,
  }, { listEnabledRoutableAgents: async() => [{ localAgentId: 'agent', displayName: 'Agent' }] }, { listOrgIds: async() => ['org-1'] });
  const runtime = new ConversationServersA2aRuntime({
    registrarFactory: { create: async() => registrar },
    listenerFactory: { create: async() => new ConversationServersA2aCompositeListener(channels, dms) },
    registrarProvider: { set: () => undefined },
    bridge: events,
    connected: events,
    agentChanges: events,
    dmChanges: dmBridge,
    isSignedIn: () => signedIn,
    logger: { warn: vi.fn(), log: vi.fn() },
    retryScheduler,
  });
  return { channels, dms, events, dmBridge, retryScheduler, runtime, signOut: () => { signedIn = false } };
}

describe('Agent DM runtime wiring', () => {
  it('routes a body-free agent-dms change to the DM listener only, ignoring other topics and malformed ids', async() => { // risk: delivery latency (D2); a DM event must trigger that DM's catch-up within seconds
    const { channels, dms, dmBridge, runtime } = setup();
    await runtime.start();
    expect(dms.start).toHaveBeenCalledTimes(1);
    expect(dms.onServersChanged).toHaveBeenCalledTimes(1);

    dmBridge.dispatch({ type: 'changed', topic: 'agent-dms', id: 'dm-1' });
    dmBridge.dispatch({ type: 'changed', topic: 'conversations', id: 'dm-2' });
    dmBridge.dispatch({ type: 'deleted', topic: 'agent-dms', id: 'dm-3' });
    dmBridge.dispatch({ type: 'changed', topic: 'agent-dms' });
    dmBridge.dispatch({ type: 'changed', topic: 'agent-dms', id: 'x'.repeat(257) });

    await vi.waitFor(() => expect(dms.onChannelChanged).toHaveBeenCalledWith('dm-1'));
    expect(dms.onChannelChanged).toHaveBeenCalledTimes(1);
    expect(channels.onChannelChanged).not.toHaveBeenCalled();
    await runtime.stop();
  });

  it('catches up DMs on every websocket reconnect alongside channels', async() => { // risk: delivery after reconnect (D5)
    const { channels, dms, events, runtime } = setup();
    await runtime.start();

    await events.reconnect();

    expect(dms.onConnected).toHaveBeenCalledTimes(1);
    expect(channels.onConnected).toHaveBeenCalledTimes(1);
    await runtime.stop();
  });

  it('keeps channel catch-up running when DM catch-up fails, and schedules a retry', async() => { // risk: availability; one failing side must not starve the other or drop the retry
    const { channels, dms, events, retryScheduler, runtime } = setup();
    await runtime.start();
    dms.onConnected.mockRejectedValueOnce(new Error('Agent DMs unavailable (503)'));

    await events.reconnect();

    expect(channels.onConnected).toHaveBeenCalledTimes(1);
    expect(retryScheduler.delays).toEqual([1_000]);
    await runtime.stop();
  });

  it('ignores DM events after sign-out', async() => { // risk: privacy; a signed-out device must not read DMs
    const { dms, dmBridge, runtime, signOut } = setup();
    await runtime.start();
    signOut();
    await runtime.stop();

    dmBridge.dispatch({ type: 'changed', topic: 'agent-dms', id: 'dm-1' });
    await Promise.resolve();

    expect(dms.onChannelChanged).not.toHaveBeenCalled();
    expect(dms.stop).toHaveBeenCalledTimes(1);
  });
});

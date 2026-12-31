// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { RemoteChatSession, type RemoteChatTransport } from '@pkg/pages/chat/services/RemoteChatSession';
import { RemoteDeviceInventoryCache } from '@pkg/pages/chat/services/RemoteDeviceInventoryCache';

class MemoryStorage implements Storage {
  readonly data = new Map<string, string>();
  get length(): number { return this.data.size }
  clear(): void { this.data.clear() }
  getItem(key: string): string | null { return this.data.get(key) ?? null }
  key(index: number): string | null { return [...this.data.keys()][index] ?? null }
  removeItem(key: string): void { this.data.delete(key) }
  setItem(key: string, value: string): void { this.data.set(key, value) }
}

let storage: MemoryStorage;

type Frame = Record<string, unknown>;
class FixtureTransport implements RemoteChatTransport {
  readonly sent: Frame[] = [];
  private listener?: (frame: Frame) => void;
  scope = { accountId: 'account-a', workspaceId: 'team-a', deviceId: 'viewer-a' };
  connectCalls = 0;
  async connect() { this.connectCalls++; return this.scope }
  async send(frame: Frame) { this.sent.push(frame); return true }
  listen(listener: (frame: Frame) => void) {
    this.listener = listener;
    return () => { this.listener = undefined };
  }
  async history() { return { status: 404 } }
  emit(frame: Frame) { this.listener?.(frame) }
}

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Remote Desktop chat', () => {
  // risk: wrong-device execution and duplicate side effects after an ambiguous ACK.
  it('keeps the draft, waits for the exact host receipt, and never sends or stops via the local graph', async() => {
    vi.useFakeTimers();
    const transport = new FixtureTransport();
    const local: string[] = [];
    const cleared: string[] = [];
    const chat = new ChatController({ sendHandler: text => { local.push(text); } });
    const viewer = new RemoteChatSession(chat, transport, text => cleared.push(text), () => true);
    viewer.mount();
    try {
      await viewer.refresh();
      const model = { modelId: 'genuine', providerId: 'the-provider' };
      const mac = { id: 'mac', name: 'Mac', models: [model] };
      const requestId = transport.sent[0].requestId;
      transport.emit({ type: 'relay_inventory_device', requestId, device: mac });
      transport.emit({ type: 'relay_inventory_complete', requestId });
      viewer.select(mac);

      chat.send('not permitted through a local adapter');
      viewer.model.value = { ...model, modelId: 'not-on-the-host' };
      await viewer.sendDraft('hello');
      expect(transport.sent.filter(frame => frame.type === 'chat')).toHaveLength(0);
      expect(local).toEqual([]);

      viewer.model.value = model;
      await viewer.sendDraft('hello');
      const sent = transport.sent.find(frame => frame.type === 'chat')!;
      expect(sent).toMatchObject({ targetDeviceId: 'mac', ...model, text: 'hello' });
      expect(viewer.running.value).toBe(false);
      expect(cleared).toEqual([]);
      await vi.advanceTimersByTimeAsync(8000);
      const lookup = transport.sent.find(frame => frame.type === 'relay_receipt');
      expect(lookup).toMatchObject({ userMessageId: sent.userMessageId, targetDeviceId: 'mac' });
      await viewer.sendDraft('hello');
      expect(transport.sent.filter(frame => frame.type === 'chat')).toHaveLength(1);

      const ack = { type: 'ack', conversationId: sent.conversationId, userMessageId: sent.userMessageId, deviceId: 'mac' };
      transport.emit({ ...ack, deviceId: 'wrong-host' });
      expect(cleared).toEqual([]);
      transport.emit(ack);
      expect(cleared).toEqual(['hello']);
      expect(viewer.running.value).toBe(true);
      // risk: missing live feedback — the transcript's typing bubble reads the same remote running source.
      expect(chat.remoteRunning.value).toBe(true);
      expect(chat.isRunning.value).toBe(false);
      chat.stop();
      expect(transport.sent.at(-1)).toMatchObject({ type: 'cancel', clientRunId: sent.userMessageId, targetDeviceId: 'mac' });
      expect(local).toEqual([]);
    } finally {
      viewer.dispose();
      chat.dispose();
    }
  });

  // risk: new viewers cannot invent a thread or carry discoveries across scopes.
  it('exposes discovery only for the current proof request and discards it on disconnect', async() => {
    const transport = new FixtureTransport();
    const chat = new ChatController();
    const viewer = new RemoteChatSession(chat, transport, () => {}, () => true);
    viewer.mount();
    try {
      await viewer.refresh();
      const requestId = transport.sent[0].requestId;
      const device = { id: 'host-a', name: 'Mac', models: [],
        threads: [{ id: 'remote_canonical_123456', updatedAt: 1000 }] };
      transport.emit({ type: 'relay_inventory_device', requestId: 'old-proof', device });
      transport.emit({ type: 'relay_inventory_complete', requestId: 'old-proof' });
      expect(chat.remoteDiscoveries.value).toEqual([]);
      transport.emit({ type: 'relay_inventory_device', requestId, device });
      transport.emit({ type: 'relay_inventory_complete', requestId });
      expect(chat.remoteDiscoveries.value).toEqual([{ updatedAt: 1000, binding: {
        accountId: 'account-a', workspaceId: 'team-a', threadId: 'remote_canonical_123456', deviceId: 'host-a', name: 'Mac',
      } }]);
      expect(transport.sent.some(frame => frame.type === 'chat')).toBe(false);
      transport.emit({ type: 'viewer_disconnected' });
      expect(chat.remoteDiscoveries.value).toEqual([]);
    } finally {
      viewer.dispose();
      chat.dispose();
    }
  });

  // risk: local chat availability; Cloud is not a dependency when using This device.
  it('preserves the original local send path without an enrolled remote viewer', () => {
    const local: string[] = [];
    const chat = new ChatController({ sendHandler: text => { local.push(text); } });
    const viewer = new RemoteChatSession(chat, new FixtureTransport(), () => {}, () => true);
    viewer.mount();
    try {
      chat.send('local chat');
      expect(local).toEqual(['local chat']);
    } finally {
      viewer.dispose();
      chat.dispose();
    }
  });
});


// risk: inventory leakage between accounts, workspaces and viewing devices.
it.each([{ accountId: 'account-b' }, { workspaceId: 'team-b' }, { deviceId: 'viewer-b' }])(
  'keeps the paired set disabled offline and clears it on context change (%j)', async (change) => {
    const transport = new FixtureTransport();
    const chat = new ChatController();
    const viewer = new RemoteChatSession(chat, transport, () => {}, () => true);
    viewer.mount();
    try {
      await viewer.refresh();
      const requestId = transport.sent.at(-1)?.requestId;
      for (const id of ['host-a', 'host-b']) {
        transport.emit({ type: 'relay_inventory_device', requestId, device: { id, name: id, models: [{ providerId: 'p', modelId: 'm' }] } });
      }
      transport.emit({ type: 'relay_inventory_complete', requestId });
      transport.emit({ type: 'viewer_disconnected' });
      expect(viewer.pickerDevices.value).toEqual(['host-a', 'host-b'].map(id =>
        expect.objectContaining({ id, online: false, models: [] })));
      expect(chat.remoteDiscoveries.value).toEqual([]);
      await viewer.refresh();
      transport.emit({ type: 'relay_inventory_complete', requestId: transport.sent.at(-1)?.requestId, offline: ['host-a'] });
      expect(viewer.pickerDevices.value.map(device => device.id)).toEqual(['host-a']);
      transport.emit({ type: 'viewer_disconnected' });
      transport.scope = { ...transport.scope, ...change };
      await viewer.refresh();
      expect(viewer.pickerDevices.value).toEqual([]);
    } finally {
      viewer.dispose();
      chat.dispose();
    }
  });

// Story: A desktop user with a paired device can open a bound remote thread in full live mode without pilot flags or historyOnly gates
// Asked: 2026-12-18 · Source: Jonathon's mobile-relay / coding-manager epic directive (PR #4235)
// Catches: RemoteChatSession blocking inventory, sending, or stopping on a bound thread behind a removed historyOnly or available gate
it('connects a cold bound thread in full live mode, fetches inventory, catches up history, and allows live send and stop', async () => {
  const transport = new FixtureTransport();
  const chat = new ChatController();
  const binding = { accountId: 'account-a', workspaceId: 'team-a', threadId: 'remote_canonical_123456', deviceId: 'host-a', name: 'Mac' };
  chat.thread.value = { ...chat.thread.value, remote: binding };
  const viewer = new RemoteChatSession(chat, transport, () => {}, () => true);
  viewer.mount();
  try {
    const history = vi.spyOn(transport, 'history');
    await viewer.refresh();
    expect(transport.connectCalls).toBe(1);
    expect(transport.sent.map(frame => frame.type)).toEqual(['relay_inventory', 'relay_subscribe']);

    const inventoryReq = transport.sent[0].requestId;
    const subscribeReq = transport.sent[1].subscriptionId;
    const model = { providerId: 'openai', modelId: 'gpt-4o-mini' };
    transport.emit({ type: 'relay_inventory_device', requestId: inventoryReq, device: { id: 'host-a', name: 'Mac', models: [model] } });
    transport.emit({ type: 'relay_inventory_complete', requestId: inventoryReq });
    transport.emit({ type: 'relay_subscribed', historyOnly: true, conversationId: binding.threadId,
      deviceId: binding.deviceId, subscriptionId: subscribeReq, clientRunId: 'live-run-1' });
    await vi.waitFor(() => expect(history).toHaveBeenCalled());

    // Legacy historyOnly field on relay_subscribed is ignored; active run can be stopped and live send works once idle.
    expect(viewer.running.value).toBe(true);
    viewer.stop();
    expect(transport.sent.at(-1)).toMatchObject({ type: 'cancel', conversationId: binding.threadId, targetDeviceId: 'host-a', clientRunId: 'live-run-1' });

    transport.emit({ type: 'stopped', conversationId: binding.threadId, deviceId: 'host-a', clientRunId: 'live-run-1' });
    viewer.model.value = model;
    expect(viewer.canSend()).toBe(true);
    await viewer.sendDraft('follow up live');
    expect(transport.sent.at(-1)).toMatchObject({ type: 'chat', conversationId: binding.threadId, targetDeviceId: 'host-a', text: 'follow up live', ...model });
  } finally {
    viewer.dispose();
    chat.dispose();
  }
});

describe('RemoteChatSession persisted device inventory cache', () => {
  // Story: A user opening a new chat tab or restarting Desktop still sees paired offline hosts in the EnvironmentPicker after Worker attestation
  // Asked: 2026-12-18 · Source: Jonathon's mobile-relay / coding-manager epic directive (PR #4235 / MF-1 PR #4236)
  // Catches: Online and offline attested devices losing their persisted keyTags across sessions or failing to restore offline hosts from relay_inventory_complete.offline
  it('persists Worker-attested online and offline devices with keyTag so a fresh session sends cached and restores offline devices', async () => {
    const model = { providerId: 'openai', modelId: 'gpt-4o-mini' };
    const transport1 = new FixtureTransport();
    const chat1 = new ChatController();
    const session1 = new RemoteChatSession(chat1, transport1, () => {}, () => true);
    session1.mount();
    try {
      await session1.refresh();
      const req1 = transport1.sent[0].requestId;
      expect(transport1.sent[0]).toMatchObject({ type: 'relay_inventory', cached: [] });
      transport1.emit({
        type: 'relay_inventory_device',
        requestId: req1,
        device: { id: 'mac-online', name: 'Studio Mac', keyTag: 'tag-online', models: [model] },
      });
      transport1.emit({
        type: 'relay_inventory_device',
        requestId: req1,
        device: { id: 'mac-offline', name: 'Laptop Mac', keyTag: 'tag-offline', models: [model] },
      });
      transport1.emit({ type: 'relay_inventory_complete', requestId: req1 });
    } finally {
      session1.dispose();
      chat1.dispose();
    }

    // Fresh RemoteChatSession (new tab / Desktop restart) reads persisted scope cache via default localStorage.
    const transport2 = new FixtureTransport();
    const chat2 = new ChatController();
    const session2 = new RemoteChatSession(chat2, transport2, () => {}, () => true);
    session2.mount();
    try {
      await session2.refresh();
      expect(transport2.sent[0]).toMatchObject({
        type: 'relay_inventory',
        cached: [
          { id: 'mac-online', keyTag: 'tag-online' },
          { id: 'mac-offline', keyTag: 'tag-offline' },
        ],
      });

      const req2 = transport2.sent[0].requestId;
      transport2.emit({
        type: 'relay_inventory_device',
        requestId: req2,
        device: { id: 'mac-online', name: 'Studio Mac', keyTag: 'tag-online', models: [model] },
      });
      transport2.emit({
        type: 'relay_inventory_complete',
        requestId: req2,
        offline: ['mac-offline'],
      });

      expect(session2.pickerDevices.value).toEqual([
        expect.objectContaining({ id: 'mac-online', name: 'Studio Mac', keyTag: 'tag-online', online: true }),
        expect.objectContaining({ id: 'mac-offline', name: 'Laptop Mac', keyTag: 'tag-offline', online: false, models: [] }),
      ]);
      expect(new RemoteDeviceInventoryCache(storage).read(transport2.scope)).toEqual([
        { id: 'mac-online', name: 'Studio Mac', keyTag: 'tag-online' },
        { id: 'mac-offline', name: 'Laptop Mac', keyTag: 'tag-offline' },
      ]);
    } finally {
      session2.dispose();
      chat2.dispose();
    }
  });

  // Story: Revoked or omitted devices are pruned from the picker and persisted cache once relay_inventory_complete returns
  // Asked: 2026-12-18 · Source: Jonathon's mobile-relay / coding-manager epic directive (PR #4235 / MF-1 PR #4236)
  // Catches: Revoked hosts remaining in offlineDevices or localStorage after the Worker omits them from relay_inventory_complete
  it('prunes revoked or omitted devices on relay_inventory_complete and clears the storage key when none remain', async () => {
    const cache = new RemoteDeviceInventoryCache(storage);
    const transport = new FixtureTransport();
    cache.write(transport.scope, [
      { id: 'host-kept', name: 'Kept Mac', keyTag: 'tag-kept' },
      { id: 'host-revoked', name: 'Revoked Mac', keyTag: 'tag-revoked' },
    ]);

    const chat = new ChatController();
    const session = new RemoteChatSession(chat, transport, () => {}, () => true);
    session.mount();
    try {
      await session.refresh();
      const req1 = transport.sent[0].requestId;
      expect(transport.sent[0].cached).toEqual([
        { id: 'host-kept', keyTag: 'tag-kept' },
        { id: 'host-revoked', keyTag: 'tag-revoked' },
      ]);

      transport.emit({ type: 'relay_inventory_complete', requestId: req1, offline: ['host-kept'] });
      expect(session.pickerDevices.value).toEqual([
        expect.objectContaining({ id: 'host-kept', name: 'Kept Mac', keyTag: 'tag-kept', online: false, models: [] }),
      ]);
      expect(cache.read(transport.scope)).toEqual([{ id: 'host-kept', name: 'Kept Mac', keyTag: 'tag-kept' }]);

      // When the last remaining device is omitted too, the storage key is removed.
      await session.refresh();
      const req2 = transport.sent.at(-1)?.requestId;
      transport.emit({ type: 'relay_inventory_complete', requestId: req2, offline: [] });
      expect(session.pickerDevices.value).toEqual([]);
      expect(cache.read(transport.scope)).toEqual([]);
      // The attested-device key is removed; nothing about a pruned host stays in storage.
      const stored = Array.from({ length: storage.length }, (_, i) => storage.key(i) as string)
        .map(key => `${ key }=${ storage.getItem(key) }`);
      expect(stored.filter(entry => /attestedDevices|host-kept|host-revoked/.test(entry))).toEqual([]);
    } finally {
      session.dispose();
      chat.dispose();
    }
  });

  // Story: Transient relay disconnects, 8s inventory timeouts, and tab disposal do not wipe paired offline devices or persisted cache
  // Asked: 2026-12-18 · Source: Jonathon's mobile-relay / coding-manager epic directive (PR #4235 / MF-1 PR #4236)
  // Catches: Temporary network blips, inventory timeouts, or tab close erasing attested devices and hiding the EnvironmentPicker
  it('preserves offlineDevices and persisted cache across viewer_disconnected, 8s inventoryTimer timeout, and dispose()', async () => {
    vi.useFakeTimers();
    const cache = new RemoteDeviceInventoryCache(storage);
    const transport = new FixtureTransport();
    const chat = new ChatController();
    const session = new RemoteChatSession(chat, transport, () => {}, () => true);
    session.mount();
    try {
      await session.refresh();
      const req1 = transport.sent[0].requestId;
      transport.emit({
        type: 'relay_inventory_device',
        requestId: req1,
        device: { id: 'host-a', name: 'Mac A', keyTag: 'tag-a', models: [{ providerId: 'p', modelId: 'm' }] },
      });
      transport.emit({
        type: 'relay_inventory_device',
        requestId: req1,
        device: { id: 'host-b', name: 'Mac B', keyTag: 'tag-b', models: [{ providerId: 'p', modelId: 'm' }] },
      });
      transport.emit({ type: 'relay_inventory_complete', requestId: req1 });

      // Transient viewer_disconnected moves online hosts to offlineDevices and keeps persisted cache intact.
      transport.emit({ type: 'viewer_disconnected' });
      expect(session.offlineDevices.value.map(device => device.id)).toEqual(['host-a', 'host-b']);
      expect(cache.read(transport.scope)).toEqual([
        { id: 'host-a', name: 'Mac A', keyTag: 'tag-a' },
        { id: 'host-b', name: 'Mac B', keyTag: 'tag-b' },
      ]);

      // Reconnect where only host-a replies before the 8s inventory timeout fires.
      await session.refresh();
      const req2 = transport.sent.at(-1)?.requestId;
      transport.emit({
        type: 'relay_inventory_device',
        requestId: req2,
        device: { id: 'host-a', name: 'Mac A', keyTag: 'tag-a', models: [{ providerId: 'p', modelId: 'm' }] },
      });
      await vi.advanceTimersByTimeAsync(8000);

      expect(session.devices.value.map(device => device.id)).toEqual(['host-a']);
      expect(session.offlineDevices.value.map(device => device.id)).toEqual(['host-b']);
      expect(cache.read(transport.scope)).toEqual([
        { id: 'host-a', name: 'Mac A', keyTag: 'tag-a' },
        { id: 'host-b', name: 'Mac B', keyTag: 'tag-b' },
      ]);
    } finally {
      session.dispose();
      chat.dispose();
    }

    // dispose() must preserve persisted cache for subsequent tabs/restarts.
    expect(cache.read(transport.scope)).toEqual([
      { id: 'host-a', name: 'Mac A', keyTag: 'tag-a' },
      { id: 'host-b', name: 'Mac B', keyTag: 'tag-b' },
    ]);
  });

  // Story: Viewer invalidation clears both in-memory offline devices and the persisted scope cache immediately
  // Asked: 2026-12-18 · Source: Jonathon's mobile-relay / coding-manager epic directive (PR #4235 / MF-1 PR #4236)
  // Catches: Invalidated viewer sessions retaining stale attested device credentials in localStorage
  it('clears offlineDevices and persisted scope cache on viewer_invalidated', async () => {
    const cache = new RemoteDeviceInventoryCache(storage);
    const transport = new FixtureTransport();
    const chat = new ChatController();
    const session = new RemoteChatSession(chat, transport, () => {}, () => true);
    session.mount();
    try {
      await session.refresh();
      const req = transport.sent[0].requestId;
      transport.emit({
        type: 'relay_inventory_device',
        requestId: req,
        device: { id: 'host-a', name: 'Mac A', keyTag: 'tag-a', models: [] },
      });
      transport.emit({ type: 'relay_inventory_complete', requestId: req });
      expect(cache.read(transport.scope)).toHaveLength(1);

      transport.emit({ type: 'viewer_invalidated' });
      expect(session.devices.value).toEqual([]);
      expect(session.offlineDevices.value).toEqual([]);
      expect(cache.read(transport.scope)).toEqual([]);
    } finally {
      session.dispose();
      chat.dispose();
    }
  });

  // Story: Switching account, workspace, or viewing device clears the prior scope's cache and never leaks it into the new scope
  // Asked: 2026-12-18 · Source: Jonathon's mobile-relay / coding-manager epic directive (PR #4235 / MF-1 PR #4236)
  // Catches: Persisted devices surviving a viewer scope switch or leaking into the new scope's relay_inventory.cached payload
  it.each([{ accountId: 'account-b' }, { workspaceId: 'team-b' }, { deviceId: 'viewer-b' }])(
    'clears prior scope cache on scope switch (%j) without leaking into the new scope', async (change) => {
      const cache = new RemoteDeviceInventoryCache(storage);
      const transport = new FixtureTransport();
      const scopeA = { ...transport.scope };
      const scopeB = { ...scopeA, ...change };
      cache.write(scopeB, [{ id: 'host-b', name: 'Mac B', keyTag: 'tag-b' }]);

      const chat = new ChatController();
      const session = new RemoteChatSession(chat, transport, () => {}, () => true);
      session.mount();
      try {
        await session.refresh();
        const reqA = transport.sent[0].requestId;
        transport.emit({
          type: 'relay_inventory_device',
          requestId: reqA,
          device: { id: 'host-a', name: 'Mac A', keyTag: 'tag-a', models: [] },
        });
        transport.emit({ type: 'relay_inventory_complete', requestId: reqA });
        expect(cache.read(scopeA)).toEqual([{ id: 'host-a', name: 'Mac A', keyTag: 'tag-a' }]);

        transport.emit({ type: 'viewer_disconnected' });
        transport.scope = scopeB;
        await session.refresh();

        expect(cache.read(scopeA)).toEqual([]);
        expect(session.offlineDevices.value).toEqual([]);
        expect(transport.sent.at(-1)).toMatchObject({
          type: 'relay_inventory',
          cached: [{ id: 'host-b', keyTag: 'tag-b' }],
        });
      } finally {
        session.dispose();
        chat.dispose();
      }
    });
});

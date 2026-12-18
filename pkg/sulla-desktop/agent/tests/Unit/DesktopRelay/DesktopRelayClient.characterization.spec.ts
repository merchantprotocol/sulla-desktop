// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Characterization specs for the desktop relay client, written against the
// pre-split desktopRelay.ts and kept unchanged across the E4 S3 split. They
// drive the public client surface with a fake WebSocket and fake timers and
// pin reconnect/backoff timing, frame formats, pairing and request dispatch.

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => {
  class FakeSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    static instances: FakeSocket[] = [];
    readyState = 0;
    bufferedAmount = 0;
    sent: string[] = [];
    closed = false;
    private readonly listeners = new Map<string, ((event: any) => void)[]>();

    constructor(readonly url: string) { FakeSocket.instances.push(this) }
    addEventListener(type: string, listener: (event: any) => void): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }

    send(data: string): void { this.sent.push(data) }
    close(): void { this.closed = true; this.readyState = 3 }
    emit(type: string, event: unknown = {}): void { for (const listener of this.listeners.get(type) ?? []) listener(event) }
    open(): void { this.readyState = 1; this.emit('open') }
    drop(): void { this.readyState = 3; this.emit('close') }
    deliver(frame: Record<string, unknown>): void { this.emit('message', { data: JSON.stringify(frame) }) }
    frames(): Record<string, unknown>[] { return this.sent.map(raw => JSON.parse(raw)) }
  }
  class FakeVaultSocket extends FakeSocket {
    failure: string | null = null;
    failureDetail = '';
    constructor(readonly room: string, readonly deviceId: string) { super(`vault:${ room }`) }
    takePendingOutbound(): string[] { return [] }
  }
  const bridge: { handler: ((message: any) => Promise<void>) | null } = { handler: null };
  return {
    FakeSocket,
    FakeVaultSocket,
    bridge,
    log:            { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    settings:       { get: vi.fn(), set: vi.fn(), getServicePassword: vi.fn(), ready: true },
    token:          vi.fn(),
    deviceId:       vi.fn(),
    usesVault:      vi.fn(),
    scribe:         vi.fn(),
    accept:         vi.fn(),
    admit:          vi.fn(),
    persist:        vi.fn(),
    approve:        vi.fn(),
    historySync:    vi.fn(),
    selection:      vi.fn(),
    filesFetch:     vi.fn(),
    acquire:        vi.fn(),
    release:        vi.fn(),
    agentChannel:   {
      connect:   vi.fn(),
      send:      vi.fn(),
      onMessage: vi.fn((_channel: string, handler: (message: any) => Promise<void>) => { bridge.handler = handler }),
    },
  };
});

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] }, Notification: { isSupported: () => false } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: fakes.log } }));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: fakes.settings }));
vi.mock('@pkg/agent/services/WebSocketClientService', () => ({ getWebSocketClientService: () => fakes.agentChannel }));
vi.mock('@pkg/main/ipcMain', () => ({ getIpcMainProxy: () => ({ handle: vi.fn() }) }));
vi.mock('@pkg/main/sullaCloudAuth', () => ({ getCurrentAccessToken: fakes.token, getCurrentUserId: async() => 'account-a' }));
vi.mock('@pkg/main/deviceIdentity', () => ({ getDesktopDeviceId: fakes.deviceId }));
vi.mock('@pkg/main/cloudRelayTransport', () => ({ cloudRelayUsesVault: fakes.usesVault, VaultRelaySocket: fakes.FakeVaultSocket }));
vi.mock('@pkg/main/sync/syncMirror', () => ({
  scribeRelayTurn:    fakes.scribe,
  acceptRelayUserTurn: fakes.accept,
  admitRelayThread: fakes.admit,
  deriveMessageId:    (conversationId: string, role: string, content: string) => `id:${ conversationId }:${ role }:${ content }`,
}));
vi.mock('@pkg/main/chatSelection', () => ({ validateChatSelection: fakes.selection }));
vi.mock('@pkg/main/sullaFilesTls', () => ({ desktopFilesFetch: fakes.filesFetch, FILES_HTTPS_ORIGIN: 'https://127.0.0.1:30124' }));
vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireRelayLiveness: fakes.acquire, releaseRelayLiveness: fakes.release }));
vi.mock('@pkg/agent/utils/sullaPaths', () => ({ resolveSullaHomeDir: () => '/tmp/sulla-relay-spec' }));
vi.mock('@pkg/main/mobileCompanion', () => ({ mobileCompanionRequest: vi.fn(), registerMobileCard: vi.fn() }));

vi.mock('../../../../main/cloud/cloudSettings', () => ({ getCloudPreferences: async() => ({ remoteAccess: true, enabled: true, conversations: fakes.historySync() }) }));
vi.mock('../../../../main/cloud/deviceKey', () => ({ signDeviceMessageExact: async() => 'fixture-proof' }));
vi.mock('../../../../main/cloud/approvedClients', () => ({
  ApprovedClients: {
    get: (id: string) => fakes.approve(id) ? { publicKey: 'fixture-viewer-key' } : undefined,
    list: () => [['viewer-a', 'fixture-viewer-key']].map(([clientId, publicKey]) => ({ clientId, publicKey })),
  },
}));
vi.mock('@pkg/main/mobileRelayContent', async importOriginal => ({
  ...await importOriginal<typeof import('@pkg/main/mobileRelayContent')>(),
  persistMobileAttachments: fakes.persist,
}));

import { DesktopRelayClient } from '@pkg/main/desktopRelay';
import type { DesktopRelayTimers, RelayInterval, RelayTimeout } from '@pkg/main/cloud/relay/DesktopRelayPorts';
import { DesktopRelayRuntimePorts } from '@pkg/main/cloud/relay/DesktopRelayRuntimePorts';
import { DesktopRelayTerminalRepository } from '@pkg/main/cloud/relay/DesktopRelayTerminalRepository';

import { up as conversations } from '../../../database/migrations/0020_create_claude_conversations_table';
import { up as messages } from '../../../database/migrations/0021_create_claude_messages_table';
import { up as scopedReceipts } from '../../../database/migrations/0167_scoped_relay_receipts';
import { up as terminalDelivery } from '../../../database/migrations/0168_scoped_terminal_delivery';
import { up as historyDelivery } from '../../../database/migrations/0169_scoped_history_delivery';

const { FakeSocket } = fakes;

async function flush(): Promise<void> {
  for (let i = 0; i < 25; i++) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
}

// Keep virtual relay time separate from PGlite and Vitest's real I/O clock.
class RelayTestClock implements DesktopRelayTimers {
  private time = 0;
  private nextId = 0;
  private readonly jobs = new Map<number, { at: number; callback: () => void; interval?: number }>();

  now(): number { return this.time }
  setTimeout(callback: () => void, delay: number): RelayTimeout {
    return this.schedule(callback, delay) as unknown as RelayTimeout;
  }

  clearTimeout(handle: RelayTimeout): void { this.jobs.delete(handle as unknown as number) }
  setInterval(callback: () => void, delay: number): RelayInterval {
    return this.schedule(callback, delay, delay) as unknown as RelayInterval;
  }

  clearInterval(handle: RelayInterval): void { this.jobs.delete(handle as unknown as number) }

  private schedule(callback: () => void, delay: number, interval?: number): number {
    const id = ++this.nextId;
    this.jobs.set(id, { at: this.time + delay, callback, interval });
    return id;
  }

  async advance(ms: number): Promise<void> {
    const deadline = this.time + ms;
    for (;;) {
      const due = [...this.jobs].filter(([, job]) => job.at <= deadline).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, job] = due;
      this.time = job.at;
      if (job.interval === undefined) this.jobs.delete(id);
      else job.at += job.interval;
      job.callback();
      await flush();
    }
    this.time = deadline;
  }
}

async function pairedClient(room = 'room-1'): Promise<DesktopRelayClient> {
  const client = new DesktopRelayClient();
  await client.setPairedUserId(room);
  await flush();
  return client;
}

describe('DesktopRelayClient characterization', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    FakeSocket.instances = [];
    fakes.bridge.handler = null;
    fakes.settings.get.mockResolvedValue('');
    fakes.settings.set.mockResolvedValue(undefined);
    fakes.settings.ready = true;
    fakes.token.mockResolvedValue('test-token');
    fakes.deviceId.mockResolvedValue('desk-1');
    fakes.usesVault.mockReturnValue(false);
    fakes.scribe.mockResolvedValue(undefined);
    fakes.accept.mockResolvedValue('accepted');
    fakes.admit.mockResolvedValue(true);
    fakes.persist.mockResolvedValue([]);
    fakes.approve.mockReturnValue(true);
    fakes.historySync.mockReturnValue(false);
    fakes.selection.mockResolvedValue({});
  });

  afterEach(() => {
    vi.clearAllMocks();
    fakes.accept.mockReset();
    fakes.admit.mockReset();
    fakes.token.mockReset();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe('pairing', () => {
    it('persists the trimmed pairing and opens a desktop socket for that room', async() => {
      // risk: data accuracy — pairing must persist exactly what the relay room uses.
      await pairedClient('  room 1 ');

      expect(fakes.settings.set).toHaveBeenCalledWith('pairedMobileUserId', 'room 1', 'string');
      expect(FakeSocket.instances).toHaveLength(1);
      expect(FakeSocket.instances[0].url).toBe('wss://sulla-workers.merchantprotocol.workers.dev/relay/room%201?role=desktop&deviceId=desk-1&token=test-token');
    });

    it('reports status changes and unpairs by closing the socket', async() => {
      // risk: sign-out — clearing the pairing must drop the live relay peer.
      const client = await pairedClient();
      const statuses: unknown[] = [];
      client.onStatusChange(status => statuses.push(status));

      FakeSocket.instances[0].open();
      await client.setPairedUserId('');

      expect(statuses).toEqual([
        { pairedUserId: 'room-1', connected: true, lastError: undefined },
        { pairedUserId: '', connected: false, lastError: undefined },
        { pairedUserId: '', connected: false, lastError: undefined },
      ]);
      expect(FakeSocket.instances[0].closed).toBe(true);
      await advance(10 * 60_000);
      expect(FakeSocket.instances).toHaveLength(1);
    });

    it('refuses to conclude "not paired" before the settings database is ready', async() => {
      // risk: data loss — a boot-time fallback read must be retried, not treated as unpaired.
      fakes.settings.ready = false;
      await expect(new DesktopRelayClient().start()).rejects.toThrow('Settings database not ready yet');
    });
  });

  describe('reconnect and backoff', () => {
    it('backs off exponentially and resets after a successful open', async() => {
      // risk: availability — the relay must keep retrying and recover promptly after success.
      await pairedClient();
      FakeSocket.instances[0].drop();
      await advance(999);
      expect(FakeSocket.instances).toHaveLength(1);
      await advance(1);
      expect(FakeSocket.instances).toHaveLength(2);

      FakeSocket.instances[1].drop();
      await advance(1_999);
      expect(FakeSocket.instances).toHaveLength(2);
      await advance(1);
      expect(FakeSocket.instances).toHaveLength(3);

      FakeSocket.instances[2].open();
      FakeSocket.instances[2].drop();
      await advance(1_000);
      expect(FakeSocket.instances).toHaveLength(4);
    });

    it('tears down a socket that never opens after 15s and retries', async() => {
      // risk: availability — a wedged handshake must not pin the client in "connecting".
      await pairedClient();
      await advance(14_999);
      expect(FakeSocket.instances[0].closed).toBe(false);
      await advance(1);
      expect(FakeSocket.instances[0].closed).toBe(true);
      await advance(1_000);
      expect(FakeSocket.instances).toHaveLength(2);
    });

    it('waits for sign-in without opening a socket and retries on the backoff', async() => {
      // risk: sign-in — no token means no socket, a clear status, and a later retry.
      fakes.token.mockResolvedValueOnce(null);
      const client = await pairedClient();

      expect(FakeSocket.instances).toHaveLength(0);
      expect(client.getStatus()).toEqual({ pairedUserId: 'room-1', connected: false, lastError: 'Not signed in — relay cannot authenticate' });
      await advance(1_000);
      expect(FakeSocket.instances).toHaveLength(1);
    });

    it('polls a locked vault every 5s without growing the delay', async() => {
      // risk: availability — unlocking the vault must reconnect within one short poll.
      fakes.usesVault.mockReturnValue(true);
      await pairedClient();
      const first = FakeSocket.instances[0] as InstanceType<typeof fakes.FakeVaultSocket>;
      expect(first).toBeInstanceOf(fakes.FakeVaultSocket);
      expect([first.room, first.deviceId]).toEqual(['room-1', 'desk-1']);

      first.failure = 'vault_locked';
      first.drop();
      await advance(4_999);
      expect(FakeSocket.instances).toHaveLength(1);
      await advance(1);
      expect(FakeSocket.instances).toHaveLength(2);

      (FakeSocket.instances[1] as InstanceType<typeof fakes.FakeVaultSocket>).failure = 'vault_locked';
      FakeSocket.instances[1].drop();
      await advance(5_000);
      expect(FakeSocket.instances).toHaveLength(3);
    });

    it('sends a heartbeat ping every 20s once open', async() => {
      // risk: availability — NAT idle timeouts kill a silent socket.
      await pairedClient();
      FakeSocket.instances[0].open();
      await advance(20_000);
      expect(FakeSocket.instances[0].sent).toContain('{"type":"ping"}');
      expect(fakes.acquire).toHaveBeenCalledWith('desktop-relay');
    });

    it('closes on suspend, stays closed while asleep, and reconnects after resume', async() => {
      // risk: availability — no reconnect storms while asleep, fast recovery on wake.
      const client = await pairedClient();
      FakeSocket.instances[0].open();
      client.handleSuspend();
      expect(FakeSocket.instances[0].closed).toBe(true);
      expect(client.getStatus().connected).toBe(false);
      await advance(10 * 60_000);
      expect(FakeSocket.instances).toHaveLength(1);

      client.handleResume();
      await advance(1_000);
      expect(FakeSocket.instances).toHaveLength(2);
    });
  });

  describe('frames', () => {
    it('queues a completion frame while the socket is down and flushes it on reconnect', async() => {
      // risk: data loss — a stop/done frame must reach mobile even across a reconnect.
      await pairedClient();
      const first = FakeSocket.instances[0];
      first.open();
      first.deliver({ type: 'chat', conversationId: 'c1', userMessageId: 'r1', messages: [{ role: 'user', content: 'hi' }] });
      await flush();
      first.readyState = 3;
      first.deliver({ type: 'cancel', conversationId: 'c1', clientRunId: 'stale' });
      first.deliver({ type: 'cancel', conversationId: 'c1', clientRunId: 'r1' });
      await flush();

      const stops = fakes.agentChannel.send.mock.calls.filter(([, frame]) => frame.type === 'stop_run');
      expect(stops).toEqual([['mobile-relay', { type: 'stop_run', data: { threadId: 'c1', relayRunId: 'r1' }, timestamp: expect.any(Number) }]]);
      await fakes.bridge.handler!({ type: 'relay_dispatch_complete', data: { thread_id: 'c1', relayRunId: 'r1', outcome: 'stopped' } });
      first.drop();
      await advance(1_000);
      const second = FakeSocket.instances[1];
      second.open();
      expect(second.frames()).toContainEqual(expect.objectContaining({ type: 'stopped', clientRunId: 'r1', conversationId: 'c1' }));
    });

    it('answers a chat without conversationId with an unstamped error frame', async() => {
      // risk: data accuracy — malformed frames are rejected, never run.
      await pairedClient();
      const socket = FakeSocket.instances[0];
      socket.open();
      socket.deliver({ type: 'chat', userMessageId: 'u1', messages: [{ role: 'user', content: 'hi' }] });
      await flush();

      expect(socket.sent).toEqual(['{"type":"error","reason":"missing_conversation_id","userMessageId":"u1"}']);
      expect(fakes.agentChannel.send).not.toHaveBeenCalled();
    });

    it('acks a duplicate chat without dispatching it again', async() => {
      // risk: irreversible side effects — a retried turn must not run the agent twice.
      fakes.accept.mockResolvedValue('duplicate');
      await pairedClient();
      const socket = FakeSocket.instances[0];
      socket.open();
      socket.deliver({ type: 'chat', conversationId: 'c1', userMessageId: 'u1', messages: [{ role: 'user', content: 'hi' }] });
      await flush();

      expect(socket.frames()).toEqual([{ type: 'ack', userMessageId: 'u1', duplicate: true, clientRunId: 'u1', conversationId: 'c1', deviceId: 'desk-1' }]);
      expect(fakes.agentChannel.send).not.toHaveBeenCalled();
      expect(fakes.scribe).not.toHaveBeenCalled();
    });
  });

  describe('request dispatch', () => {
    it('dispatches a userMessageId only once when the accepted ACK is lost and retried', async() => {
      // risk: irreversible side effects — a lost receipt must not execute the mobile turn twice.
      fakes.accept.mockResolvedValueOnce('accepted').mockResolvedValueOnce('duplicate');
      await pairedClient();
      const socket = FakeSocket.instances[0];
      socket.open();
      const originalSend = socket.send.bind(socket);
      let lostAck = false;
      vi.spyOn(socket, 'send').mockImplementation(data => {
        const frame = JSON.parse(data);
        if (frame.type === 'ack' && !lostAck) {
          lostAck = true;
          return;
        }
        originalSend(data);
      });
      const mobileRetry = { type: 'chat', conversationId: 'c1', userMessageId: 'retry-1', messages: [{ role: 'user', content: 'hello' }] };

      socket.deliver(mobileRetry);
      await flush();
      const dispatched = () => fakes.agentChannel.send.mock.calls.filter(([, frame]) => frame.type === 'user_message');
      expect(lostAck).toBe(true);
      expect(dispatched()).toHaveLength(1);
      expect(dispatched()[0][1].data.metadata).toMatchObject({ inputProducerId: 'relay:c1:retry-1' });
      expect(socket.frames().filter(frame => frame.type === 'ack')).toEqual([]);

      socket.deliver(mobileRetry);
      await flush();
      expect(dispatched()).toHaveLength(1);

      await fakes.bridge.handler!({ type: 'relay_dispatch_complete', data: { thread_id: 'c1', relayRunId: 'retry-1', outcome: 'accepted' } });
      await flush();

      expect(fakes.accept).toHaveBeenCalledTimes(2);
      expect(dispatched()).toHaveLength(1);
      expect(socket.frames().filter(frame => frame.type === 'ack')).toEqual([
        expect.objectContaining({ userMessageId: 'retry-1', clientRunId: 'retry-1', duplicate: true }),
      ]);
    });

    it('does not ACK or dispatch until acceptance commits, then dispatches only the winner', async() => {
      // risk: irreversible side effects — concurrent delivery must not start two turns.
      let commit!: (value: 'accepted' | 'duplicate') => void;
      let retry!: (value: 'accepted' | 'duplicate') => void;
      fakes.accept
        .mockImplementationOnce(() => new Promise(resolve => { commit = resolve }))
        .mockImplementationOnce(() => new Promise(resolve => { retry = resolve }));
      await pairedClient();
      const socket = FakeSocket.instances[0];
      socket.open();
      const frame = { type: 'chat', conversationId: 'thread_1', userMessageId: 'u1', clientRunId: 'run1', messages: [{ role: 'user', content: 'hello' }] };
      socket.deliver(frame);
      socket.deliver(frame);
      await flush();
      expect(socket.frames()).toEqual([]);
      expect(fakes.agentChannel.send).not.toHaveBeenCalled();
      commit('accepted');
      await flush();
      expect(fakes.agentChannel.send).toHaveBeenCalledTimes(1);
      expect(socket.frames()).toEqual([
        expect.objectContaining({ type: 'ack', userMessageId: 'u1', clientRunId: 'u1' }),
      ]);
      // Complete the winning run so waitForIdle releases the queued duplicate into durable acceptance.
      await fakes.bridge.handler!({ type: 'relay_dispatch_complete', data: { thread_id: 'thread_1', relayRunId: 'u1', outcome: 'accepted' } });
      await flush();
      retry('duplicate');
      await flush();
      expect(fakes.agentChannel.send).toHaveBeenCalledTimes(1);
      expect(socket.frames().filter(frame => frame.type === 'ack')).toEqual([
        expect.objectContaining({ type: 'ack', userMessageId: 'u1', clientRunId: 'u1' }),
        expect.objectContaining({ type: 'ack', userMessageId: 'u1', clientRunId: 'u1', duplicate: true }),
      ]);
    });

    it('fails without ACK or dispatch if durable acceptance throws or rejects the identity', async() => {
      // risk: data loss and cross-thread replay — neither outcome may clear the outbox or run.
      fakes.accept.mockRejectedValueOnce(new Error('commit outcome unknown')).mockResolvedValueOnce('conflict');
      await pairedClient();
      const socket = FakeSocket.instances[0];
      socket.open();
      const frame = { type: 'chat', conversationId: 'c1', userMessageId: 'u1', messages: [{ role: 'user', content: 'hello' }] };
      socket.deliver(frame);
      await flush();
      socket.deliver(frame);
      await flush();
      expect(fakes.agentChannel.send).not.toHaveBeenCalled();
      expect(socket.frames()).toEqual([
        expect.objectContaining({ type: 'error', reason: 'acceptance_unavailable', userMessageId: 'u1' }),
        expect.objectContaining({ type: 'error', reason: 'message_identity_conflict', userMessageId: 'u1' }),
      ]);
    });

    it('scribes, acks and dispatches a mobile chat, then relays streaming and done', async() => {
      // risk: data loss — the user turn is scribed before the ack, and the final reply is scribed and delivered once.
      await pairedClient();
      const socket = FakeSocket.instances[0];
      socket.open();
      socket.deliver({ type: 'chat', conversationId: 'c1', userMessageId: 'u1', messages: [{ role: 'user', content: ' hello ' }] });
      await flush();

      expect(fakes.accept).toHaveBeenCalledWith({ conversationId: 'c1', role: 'user', content: 'hello', ts: expect.any(String), id: 'u1' });
      expect(socket.sent[0]).toBe('{"type":"ack","userMessageId":"u1","clientRunId":"u1","conversationId":"c1","deviceId":"desk-1"}');
      expect(fakes.agentChannel.connect).toHaveBeenCalledWith('mobile-relay');
      expect(fakes.agentChannel.send).toHaveBeenCalledWith('mobile-relay', {
        type:      'user_message',
        data:      { content: 'hello', threadId: 'c1', relayRunId: 'u1', metadata: { source: 'mobile-relay', inputProducerId: 'relay:c1:u1', inputSource: 'keyboard', conversationId: 'c1' } },
        timestamp: expect.any(Number),
      });

      await advance(15_000);
      expect(socket.frames()).toContainEqual({ type: 'keepalive', clientRunId: 'u1', userMessageId: 'u1', conversationId: 'c1', deviceId: 'desk-1' });

      await fakes.bridge.handler!({ type: 'assistant_message', data: { kind: 'streaming', thread_id: 'c1', content: 'Hi there' } });
      await fakes.bridge.handler!({ type: 'transfer_data', data: { content: 'graph_execution_complete', thread_id: 'c1' } });

      await fakes.bridge.handler!({ type: 'relay_dispatch_complete', data: { thread_id: 'c1', relayRunId: 'u1', outcome: 'accepted' } });
      const frames = socket.frames();
      expect(frames).toContainEqual({ type: 'chunk', delta: 'Hi there', clientRunId: 'u1', userMessageId: 'u1', conversationId: 'c1', deviceId: 'desk-1' });
      expect(frames[frames.length - 1]).toMatchObject({ type: 'done', outcome: 'completed', content: 'Hi there', id: 'id:c1:assistant:Hi there', clientRunId: 'u1', userMessageId: 'u1', conversationId: 'c1', deviceId: 'desk-1' });
      expect(fakes.scribe).toHaveBeenCalledWith({ conversationId: 'c1', role: 'assistant', content: 'Hi there', ts: expect.any(String), id: 'id:c1:assistant:Hi there' });

      const sentBefore = socket.sent.length;
      await advance(30_000);
      expect(socket.frames().slice(sentBefore).filter(frame => frame.type === 'keepalive')).toEqual([]);
    });

    it('ignores a chat addressed to a different desktop', async() => {
      // risk: tenant/device isolation — another desktop's turn must never run here.
      await pairedClient();
      const socket = FakeSocket.instances[0];
      socket.open();
      socket.deliver({ type: 'chat', targetDeviceId: 'desk-2', conversationId: 'c1', userMessageId: 'u1', messages: [{ role: 'user', content: 'hi' }] });
      await flush();

      expect(socket.sent).toEqual([]);
      expect(fakes.scribe).not.toHaveBeenCalled();
    });

    it('routes secure-channel replies to the caller instead of the relay socket', async() => {
      // risk: privacy — a dashboard conversation must not leak to the legacy mobile room.
      const client = await pairedClient();
      const socket = FakeSocket.instances[0];
      socket.open();
      const reply = vi.fn();
      const respond = vi.fn();

      await client.handleRemoteCommand({ type: 'chat', conversationId: 'c2', userMessageId: 'u2', messages: [{ role: 'user', content: 'hey' }] }, reply, respond);

      expect(respond).toHaveBeenCalledWith({ type: 'ack', userMessageId: 'u2', clientRunId: 'u2', conversationId: 'c2', deviceId: 'desk-1' });
      expect(reply).not.toHaveBeenCalled();
      expect(socket.sent).toEqual([]);

      await client.handleRemoteCommand({ type: 'chat', userMessageId: 'u3' }, reply, respond);
      expect(respond).toHaveBeenCalledWith({ type: 'error', reason: 'missing_conversation_id', userMessageId: 'u3' });
    });

    // Story: Desktop host always serves relay_inventory_check and scoped commands without SULLA_SHARED_LIVE_RELAY so paired desktop chat works out of the box
    // Asked: 2026-12-18 · Source: Jonathon's mobile-relay / coding-manager epic directive (PR #4235)
    // Catches: DesktopRelayClient gating relay_inventory_check or scoped commands behind SULLA_SHARED_LIVE_RELAY or sharedRelayEnabled
    it('routes relay_inventory_check and scoped commands without SULLA_SHARED_LIVE_RELAY', async() => {
      vi.stubEnv('SULLA_SHARED_LIVE_RELAY', 'off');
      fakes.historySync.mockReturnValue(true);
      const base = new DesktopRelayRuntimePorts().create();
      const client = new DesktopRelayClient({
        ...base,
        chat: {
          ...base.chat,
          modelCapabilities: async() => [{ providerId: 'openai', modelId: 'gpt-4o-mini' }],
          discoverThreads: async() => [{ id: 'remote_discovered_1234', updatedAt: 1700000000000 }],
        },
      });
      await client.setPairedUserId('account-a');
      await flush();
      const socket = FakeSocket.instances[0];
      socket.open();
      socket.deliver({ type: 'relay_device_challenge', nonce: '12345678-1234-1234-1234-123456789abc' });
      await flush();
      socket.deliver({ type: 'relay_device_ready' });
      await flush();

      const scopedBase = {
        targetDeviceId: 'desk-1',
        relayScope: 'v1',
        accountId: 'account-a',
        workspaceId: 'workspace-a',
        viewerId: 'viewer-a',
        viewerKey: 'fixture-viewer-key',
      };
      socket.deliver({ ...scopedBase, type: 'relay_inventory_check', relayRequest: 'inv-1' });
      await flush();
      expect(socket.frames()).toContainEqual({
        type: 'relay_inventory_result',
        relayScope: 'v1',
        relayRequest: 'inv-1',
        allowed: true,
        models: [{ providerId: 'openai', modelId: 'gpt-4o-mini' }],
        threads: [{ id: 'remote_discovered_1234', updatedAt: 1700000000000 }],
      });

      socket.deliver({ ...scopedBase, type: 'relay_subscribe', conversationId: 'remote_fixture_1234', relayRequest: 'sub-1' });
      await flush();
      expect(socket.frames()).toContainEqual(expect.objectContaining({
        type: 'relay_subscribed',
        conversationId: 'remote_fixture_1234',
        relayRequest: 'sub-1',
      }));
    });

    it('answers scoped denial without dispatch and grants history only with current pairing and consent', async() => {
      // risk: silently dropped cancellations and history disclosure outside current consent.
      await pairedClient();
      const socket = FakeSocket.instances[0];
      socket.open();
      socket.deliver({ type: 'relay_device_challenge', nonce: '12345678-1234-1234-1234-123456789abc' });
      await flush();
      socket.deliver({ type: 'relay_device_ready' });
      const frame = { conversationId: 'remote_fixture_1234', targetDeviceId: 'desk-1',
        relayScope: 'v1', accountId: 'account-a', workspaceId: 'workspace-a',
        viewerId: 'viewer-a', viewerKey: 'fixture-viewer-key', relayRequest: 'request-a' };
      fakes.admit.mockResolvedValueOnce(false);
      socket.deliver({ ...frame, type: 'cancel' });
      await flush();
      expect(socket.frames().at(-1)).toMatchObject({ type: 'error', reason: 'thread_not_authorized', relayRequest: 'request-a' });
      expect(fakes.agentChannel.send).not.toHaveBeenCalled();
      socket.deliver({ ...frame, type: 'relay_history_check', relayRequest: 'request-b' });
      await flush();
      expect(socket.frames().at(-1)).toMatchObject({ type: 'error', relayRequest: 'request-b' });
      fakes.historySync.mockReturnValue(true);
      socket.deliver({ ...frame, type: 'relay_history_check', relayRequest: 'request-c' });
      await flush();
      expect(socket.frames().at(-1)).toMatchObject({ type: 'relay_history_allowed', relayRequest: 'request-c' });
      fakes.approve.mockReturnValue(false);
      socket.deliver({ ...frame, type: 'relay_history_check', relayRequest: 'request-d' });
      await flush();
      expect(socket.frames().at(-1)).toMatchObject({ type: 'error', relayRequest: 'request-d' });
    });

    it('retries a real local status failure, then resends the committed status after process reconnect without dispatch', async() => {
      // risk: claiming an uncommitted result or replaying agent side effects.
      vi.useRealTimers();
      const db = new PGlite();
      const clock = new RelayTestClock();
      const ports = { ...new DesktopRelayRuntimePorts().create(), timers: clock };
      let first: DesktopRelayClient | undefined;
      let restarted: DesktopRelayClient | undefined;
      const localWriteErrors: unknown[] = [];
      const terminalDb: ConstructorParameters<typeof DesktopRelayTerminalRepository>[0] = {
        query: async<T>(sql: string, values: string[]) => (await db.query<T>(sql, values)).rows,
        transaction: work => db.transaction(tx => work({
          query: async(sql, values) => {
            try {
              return await tx.query(sql, values);
            } catch (error) {
              localWriteErrors.push(error);
              throw error;
            }
          },
        })),
      };
      const thread = 'remote_fixture_1234';
      const frame = { conversationId: thread, targetDeviceId: 'desk-1', relayScope: 'v1',
        accountId: 'account-a', workspaceId: 'workspace-a', viewerId: 'viewer-a', viewerKey: 'fixture-viewer-key' };
      const prove = async(socket: InstanceType<typeof FakeSocket>) => {
        socket.open();
        socket.deliver({ type: 'relay_device_challenge', nonce: '12345678-1234-1234-1234-123456789abc' });
        await flush();
        socket.deliver({ type: 'relay_device_ready' });
        await flush();
      };
      const rows = () => db.query("SELECT content, relay_terminal_pending FROM claude_messages WHERE role='tool'");
      try {
        fakes.historySync.mockReturnValue(true);
        await db.exec(conversations + messages + scopedReceipts + terminalDelivery + historyDelivery + `
          INSERT INTO claude_conversations (id, contractor_id, relay_workspace_id, relay_host_device_id)
            VALUES ('remote_fixture_1234','account-a','workspace-a','desk-1');
          INSERT INTO claude_messages (id, contractor_id, conversation_id, role, content, status, routed_to)
            VALUES ('run-a','account-a','remote_fixture_1234','user','local user text','sent','desktop');
          ALTER TABLE claude_messages ADD CONSTRAINT fixture_outage CHECK (role != 'tool');
        `);
        const firstTerminal = new DesktopRelayTerminalRepository(terminalDb);
        first = new DesktopRelayClient({ ...ports, terminal: firstTerminal, scopedText: firstTerminal });
        await first.setPairedUserId('account-a');
        await flush();
        const socket = FakeSocket.instances[0];
        await prove(socket);
        socket.deliver({ ...frame, type: 'chat', relayRequest: 'req', userMessageId: 'run-a',
          messages: [{ role: 'user', content: 'local user text' }] });
        await flush();
        expect(fakes.agentChannel.send).toHaveBeenCalledTimes(1);
        await fakes.bridge.handler!({ type: 'relay_dispatch_complete', data: { thread_id: thread, relayRunId: 'run-a', outcome: 'stopped' } });
        expect(localWriteErrors).toContainEqual(expect.objectContaining({ code: '23514', constraint: 'fixture_outage' }));
        expect(socket.frames()).toContainEqual(expect.objectContaining({ type: 'error', reason: 'relay_history_unavailable' }));
        expect(socket.frames().some(out => out.type === 'relay_terminal' || out.type === 'stopped')).toBe(false);
        expect((await rows()).rows).toEqual([]);
        socket.drop();
        await db.exec('ALTER TABLE claude_messages DROP CONSTRAINT fixture_outage');
        // waitFor's interval is wall time even under fake timers. Drive relay
        // deadlines separately, and query committed state on the real clock.
        await vi.waitFor(async() => {
          await clock.advance(15_000);
          expect((await rows()).rows).toEqual([expect.objectContaining({
            content: '{"sullaCard":{"version":1,"kind":"run_outcome","runId":"run-a","outcome":"stopped"}}',
            relay_terminal_pending: expect.objectContaining({ run: 'run-a' }),
          })]);
        }, { timeout: 3_000 });
        const durable = await rows();
        // Restart only after the pending row commits. Power loss before
        // any local status commit cannot recover the in-memory result.
        await first.setPairedUserId('');

        fakes.approve.mockReturnValue(false);
        const restartedTerminal = new DesktopRelayTerminalRepository(terminalDb);
        restarted = new DesktopRelayClient({ ...ports, terminal: restartedTerminal, scopedText: restartedTerminal });
        await restarted.setPairedUserId('account-a');
        await flush();
        const replacement = FakeSocket.instances.at(-1)!;
        fakes.approve.mockClear();
        await prove(replacement);
        await vi.waitFor(() => expect(fakes.approve).toHaveBeenCalledWith('viewer-a'));
        expect(replacement.frames().some(out => out.type === 'relay_terminal')).toBe(false);
        expect((await rows()).rows).toEqual(durable.rows);

        fakes.approve.mockReturnValue(true);
        await vi.waitFor(async() => {
          replacement.deliver({ type: 'pong' });
          await clock.advance(15_000);
          expect(replacement.frames().some(out => out.type === 'relay_terminal')).toBe(true);
        }, { timeout: 3_000 });
        const report = replacement.frames().find(out => out.type === 'relay_terminal');
        expect(report).toEqual({
          type: 'relay_terminal', relayScope: 'v1', conversationId: thread, accountId: 'account-a', workspaceId: 'workspace-a',
          viewerId: 'viewer-a', viewerKey: 'fixture-viewer-key', clientRunId: 'run-a', outcome: 'stopped',
          relayApprovals: [['viewer-a', 'fixture-viewer-key']],
        });
        replacement.deliver({ ...frame, type: 'relay_terminal_committed', clientRunId: 'run-a', outcome: 'stopped' });
        await vi.waitFor(async() => expect((await rows()).rows).toEqual([expect.objectContaining({ relay_terminal_pending: null })]));
        const attempts = replacement.frames().filter(out => out.type === 'relay_terminal').length;
        // Give each retry a real DB round trip before advancing again.
        for (let retry = 0; retry < 2; retry++) {
          replacement.deliver({ type: 'pong' });
          await clock.advance(15_000);
          expect((await rows()).rows).toEqual([expect.objectContaining({ relay_terminal_pending: null })]);
          await flush();
        }
        expect(replacement.readyState).toBe(FakeSocket.OPEN);
        expect(replacement.frames().filter(out => out.type === 'relay_terminal')).toHaveLength(attempts);
        expect(fakes.agentChannel.send).toHaveBeenCalledTimes(1);
        expect(fakes.scribe).not.toHaveBeenCalled(); // No transcript resend.
      } finally {
        await first?.setPairedUserId('');
        await restarted?.setPairedUserId('');
        await db.close();
      }
    });

    it('never stages attachments for denied, scoped, or duplicate claims, and keeps a retry canonical', async() => {
      // risk: filesystem mutations and duplicate execution.
      fakes.accept.mockResolvedValueOnce('duplicate').mockResolvedValueOnce('accepted');
      await pairedClient();
      const socket = FakeSocket.instances[0];
      socket.open();
      const attachmentMessages = [{ role: 'user', content: [
        { type: 'text', text: 'Review' },
        { type: 'document', source: { type: 'base64', media_type: 'text/plain', data: 'eA==' }, title: 'fixture.txt' },
      ] }];
      const frame = { type: 'chat', conversationId: 'remote_fixture_1234', targetDeviceId: 'desk-1',
        relayScope: 'v1', accountId: 'account-a', workspaceId: 'workspace-a', viewerId: 'viewer-a', viewerKey: 'fixture-viewer-key', relayRequest: 'request-a',
        userMessageId: 'msg-unique', clientRunId: 'unstable-retry', messages: [{ role: 'user', content: 'Review' }] };
      socket.deliver(frame);
      await flush();
      expect(fakes.accept).not.toHaveBeenCalled();
      socket.deliver({ type: 'relay_device_challenge', nonce: '12345678-1234-1234-1234-123456789abc' });
      await flush();
      socket.deliver({ type: 'relay_device_ready' });
      socket.deliver({ ...frame, accountId: 'different-account' });
      socket.deliver({ ...frame, targetDeviceId: 'different-host' });
      await flush();
      expect(fakes.accept).not.toHaveBeenCalled();
      // Scoped remote chats reject attachments before acceptance or staging.
      socket.deliver({ ...frame, relayRequest: 'request-att', messages: attachmentMessages });
      await flush();
      expect(socket.frames()).toContainEqual(expect.objectContaining({
        type: 'error', reason: 'unsupported_attachments', relayRequest: 'request-att', definitelyNotAccepted: true,
      }));
      expect(fakes.accept).not.toHaveBeenCalled();
      expect(fakes.persist).not.toHaveBeenCalled();

      fakes.admit.mockResolvedValueOnce(false);
      socket.deliver(frame);
      await flush();
      expect(fakes.accept).not.toHaveBeenCalled();
      socket.deliver({ ...frame, relayRequest: 'request-b' });
      await flush();
      expect(socket.frames()).toContainEqual(expect.objectContaining({
        type: 'ack', relayRequest: 'request-b', clientRunId: 'msg-unique', duplicate: true,
      }));
      expect(fakes.persist).not.toHaveBeenCalled();
      expect(fakes.accept).toHaveBeenCalledWith(expect.objectContaining({
        scope: { accountId: 'account-a', workspaceId: 'workspace-a', hostDeviceId: 'desk-1' },
      }));
      socket.deliver({ ...frame, relayRequest: 'request-c' });
      await flush();
      expect(fakes.agentChannel.send).toHaveBeenCalledOnce();

      // Legacy mobile chat with attachments never stages on duplicate, and stages once on accepted claim.
      fakes.accept.mockResolvedValueOnce('duplicate').mockResolvedValueOnce('accepted');
      const mobileFrame = { type: 'chat', conversationId: 'mobile-thread-1', userMessageId: 'mobile-att-1', messages: attachmentMessages };
      socket.deliver(mobileFrame);
      await flush();
      expect(fakes.persist).not.toHaveBeenCalled();
      socket.deliver(mobileFrame);
      await flush();
      expect(fakes.persist).toHaveBeenCalledOnce();
      expect(fakes.agentChannel.send).toHaveBeenCalledTimes(2);
    });

    it('streams a shared file as start, base64 chunk and end frames', async() => {
      // risk: data accuracy — shared file bytes must arrive intact and in order.
      fakes.settings.getServicePassword.mockResolvedValue('files-token');
      fakes.filesFetch.mockResolvedValue(new Response('abc', { status: 200, headers: { 'content-type': 'text/plain', 'x-sulla-filename': 'a.txt', 'content-length': '3' } }));
      await pairedClient();
      const socket = FakeSocket.instances[0];
      socket.open();
      socket.deliver({ type: 'share_fetch', requestId: 'q1', linkId: 'link 1', targetDeviceId: 'desk-1' });
      await advance(0);
      await flush();

      const [url, init] = fakes.filesFetch.mock.calls[0];
      expect(String(url)).toBe('https://127.0.0.1:30124/v1/local/shares/link%201/content');
      expect(init.headers.get('X-Sulla-Files-Token')).toBe('files-token');
      expect(socket.frames()).toEqual([
        { type: 'share_fetch_start', requestId: 'q1', status: 200, mime: 'text/plain', name: 'a.txt', contentLength: 3, acceptRanges: 'bytes' },
        { type: 'share_fetch_chunk', requestId: 'q1', data: 'YWJj' },
        { type: 'share_fetch_end', requestId: 'q1' },
      ]);
    });
  });
});

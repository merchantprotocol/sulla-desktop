// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Chat over the Mac-to-Mac link (Epic A): the viewer, chat host and relay request handlers on two loopback
 * links. The agent run, transcript store and dispatch queue are in-memory fakes. Synthetic data only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DesktopRelayRequestHandlers } from '@pkg/main/cloud/relay/DesktopRelayRequestHandlers';
import { MacLinkChatViewer } from '@pkg/main/cloud/remoteChat/MacLinkChatViewer';
import { RemoteChatTransportRouter } from '@pkg/main/cloud/remoteChat/RemoteChatTransportRouter';
import { LoopbackMacLink } from '@pkg/main/macLink/LoopbackMacLink';
import type { MacLink } from '@pkg/main/macLink/MacLinkContract';
import { MacLinkChatEgressGuard } from '@pkg/main/macLink/chat/MacLinkChatEgressGuard';
import { MacLinkChatHistoryRedactor } from '@pkg/main/macLink/chat/MacLinkChatHistoryRedactor';
import { MacLinkChatHost } from '@pkg/main/macLink/chat/MacLinkChatHost';
import { MacLinkChatMetrics } from '@pkg/main/macLink/chat/MacLinkChatMetrics';
import { LinkJournal } from '@pkg/main/macLink/link/LinkJournal';
import { RealMacLink } from '@pkg/main/macLink/link/RealMacLink';

import { ManualClock, MemoryPeerDirectory, MemoryRoute, fakeAuthenticator, peerRecord, settle, until } from './MacLinkTestKit';

vi.mock('@pkg/utils/logging', () => {
  const log = { log: () => undefined, debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
  return { default: new Proxy({}, { get: () => log }) };
});

const THREAD = 'remote_thread_000000000001';

/** One Mac: real handlers, host and viewer around a fake agent run. */
function machine<L extends MacLink = LoopbackMacLink>(link: L, peerId: string, directory = new MemoryPeerDirectory([peerRecord(peerId)]), history: unknown = {}) {
  const active = new Map<string, string>();
  const replies = new Map<string, (frame: any) => unknown>();
  const agentMessages: any[] = [];
  const queue: any[] = [];
  const scopedReplies: any[] = [];
  const accepted: string[] = [];
  const control = { accept: async(_id: string): Promise<void> => undefined };
  const outbox = {
    setSecureRoute:   (thread: string, reply: any) => replies.set(thread, reply),
    clearSecureRoute: (thread: string) => replies.delete(thread),
    activeRun:        (thread: string) => active.get(thread),
    registerRun:      (thread: string, run: string) => active.set(thread, run),
    beginRun:         () => undefined,
    completeRun:      (thread: string) => active.delete(thread),
    waitForIdle:      () => new Promise<void>(() => undefined),
    sendScoped:       (_thread: string, frame: any) => scopedReplies.push(frame),
  };
  const scribe = {
    acceptUserTurn: async(thread: string, id: string, content: string, _s: unknown, _o: unknown, dispatch: any) => {
      await control.accept(id);
      accepted.push(id);
      queue.push({ ...dispatch, threadId: thread, sendId: id, content });
      return 'accepted';
    },
    inputProducerId: () => 'producer',
  };
  const dispatches = {
    pending:       async() => queue.splice(0, 1),
    cancelPending: async() => false,
  };
  const chat = {
    currentRelayAccount: async() => 'account-a',
    admitRelayThread:    async() => true,
    validateSelection:   async(msg: any) => ({ providerId: msg.providerId, modelId: msg.modelId }),
    approveViewer:       async() => true,
  };
  const handlers = new DesktopRelayRequestHandlers(
    { deviceId: link.localDeviceId() }, async() => link.localDeviceId(), outbox as any, { ensureBridged: () => undefined } as any,
    scribe as any, () => ({ send: (_c: string, message: any) => agentMessages.push(message) }) as any, chat as any,
    { log: () => undefined, warn: () => undefined, error: () => undefined } as any, directory, dispatches as any,
  );
  handlers.setPeerDirectory(directory);
  const received: any[] = [];
  const guard = new MacLinkChatEgressGuard();
  const viewer = new MacLinkChatViewer(link, frame => received.push(frame), guard, new MacLinkChatMetrics(() => Date.now(), () => undefined),
    () => undefined, id => handlers.pairedPeerAuthorized(id));
  const host = new MacLinkChatHost(link, handlers as any, history as any, viewer, guard, new MacLinkChatHistoryRedactor(guard));
  viewer.start();
  host.start();
  return { link, directory, handlers, viewer, host, received, agentMessages, replies, accepted, scopedReplies, control };
}

const command = (id: string, text = 'hello') => ({
  type: 'chat', targetDeviceId: 'imac', conversationId: THREAD, userMessageId: id, providerId: 'p', modelId: 'm', text,
});
const runs = (side: ReturnType<typeof machine>) => side.agentMessages.filter(message => message.type === 'user_message');

describe('Mac-to-Mac chat', () => {
  let mac: ReturnType<typeof machine<LoopbackMacLink>>;
  let imac: ReturnType<typeof machine<LoopbackMacLink>>;
  beforeEach(() => {
    const a = new LoopbackMacLink('mac');
    const b = new LoopbackMacLink('imac');
    LoopbackMacLink.connect(a, b);
    mac = machine(a, 'imac');
    imac = machine(b, 'mac');
  });
  afterEach(() => {
    for (const side of [mac, imac]) { side.viewer.dispose(); side.host.dispose() }
  });

  const acks = () => mac.received.filter(frame => frame.type === 'ack').map(frame => frame.userMessageId);
  const startRun = async(id: string) => {
    await mac.viewer.send(command(id));
    await until(() => runs(imac).length === 1 && acks().includes(id));
  };

  // Story 5: The iMac confirms a message right away while the reply is still being worked on
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC3 (host acks within 200 ms)
  // Catches: the host waiting for the run to finish before acknowledging
  it('acknowledges within 200 ms without waiting for the run, including a second message', async() => {
    const started = Date.now();
    await startRun('m1');
    await mac.viewer.send(command('m2'));
    await until(() => acks().includes('m2'));

    expect(Date.now() - started).toBeLessThan(200);
    expect(mac.received.some(frame => frame.type === 'done')).toBe(false);
  });

  // Story 5: Stop reaches the iMac's running reply even while another message is still being accepted
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC7
  // Catches: Stop waiting in line behind a slow message
  it('stops the running reply while the chat lane is blocked', async() => {
    await startRun('m1');
    imac.control.accept = () => new Promise<void>(() => undefined);
    await mac.viewer.send(command('m2'));
    await mac.viewer.send({ type: 'cancel', targetDeviceId: 'imac', conversationId: THREAD, clientRunId: 'm1' });

    await until(() => imac.agentMessages.some(message => message.type === 'stop_run' && message.data.relayRunId === 'm1'), 500);
  });

  // Story 5: A message that cannot be sent is reported as failed and is not delivered later by itself
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC6
  // Catches: offline sends queuing silently
  it('fails an offline send and delivers nothing when the iMac returns', async() => {
    mac.link.setOnline(false);
    await expect(mac.viewer.send(command('m1'))).resolves.toBe(false);
    mac.link.setOnline(true);
    await settle();

    expect(await mac.link.pending('imac')).toBe(0);
    expect(imac.accepted).toEqual([]);
  });

  // Story 5: Losing the iMac shows the chat as disconnected, and its return is announced so it can catch up
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC5 and AC6
  // Catches: the chat looking live while the peer is gone
  it('reports the peer going offline and coming back', () => {
    const emit = (from: string, to: string) => (mac.link as any).emit({ type: 'route-changed', deviceId: 'imac', from, to });
    emit('direct', 'offline');
    emit('offline', 'cloud');

    expect(mac.received.map(frame => [frame.type, frame.deviceId])).toEqual([['viewer_disconnected', 'imac'], ['mac_link_peer_online', 'imac']]);
  });

  // Story 5: A key in a streamed reply never reaches the other Mac, even split across updates
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC13
  // Catches: redaction applied per update, so two halves of a key get through
  it('redacts a credential split across streamed updates', async() => {
    await startRun('m1');
    const secret = ['sk', 'ant', 'api03', 'Zq9'.repeat(16)].join('-');
    const lead = 'word '.repeat(100);
    const reply = imac.replies.get(THREAD)!;
    const chunk = (delta: string) => reply({ type: 'chunk', conversationId: THREAD, clientRunId: 'm1', delta });
    await chunk(lead + secret.slice(0, 20));
    await chunk(`${ lead }${ secret.slice(0, 30) }`);
    await chunk(`${ lead }${ secret } ${ lead }`);
    await reply({ type: 'done', conversationId: THREAD, clientRunId: 'm1', id: 'a1', content: `${ lead }${ secret } end` });
    await until(() => mac.received.some(frame => frame.type === 'done'));

    const shown = JSON.stringify(mac.received);
    expect(shown).not.toContain(secret.slice(0, 14));
    expect(shown).not.toContain('Zq9Zq9');
    expect(shown).toContain('[redacted credential]');
  });

  // Story 5: A long login token being streamed is not shown piece by piece before it is complete
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC13
  // Catches: the held-back tail being shorter than the token, so its first parts are sent unredacted
  it('holds back a partial token longer than the tail', async() => {
    await startRun('m1');
    const header = `eyJ${ 'hbGciOi'.repeat(4) }`;
    const partial = `${ header }.eyJ${ 'c3ViIjoi'.repeat(100) }`;
    await imac.replies.get(THREAD)!({ type: 'chunk', conversationId: THREAD, clientRunId: 'm1', delta: `here it is ${ partial }` });
    await settle();

    expect(JSON.stringify(mac.received)).not.toContain(header);
  });

  // Story 5: A very long reply still finishes on the other Mac instead of failing
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, break-it charter (very long streamed replies)
  // Catches: an oversize reply turning into an error or a permission failure
  it('finishes an oversize reply and asks the viewer to reload the history', async() => {
    await startRun('m1');
    await imac.replies.get(THREAD)!({ type: 'done', conversationId: THREAD, clientRunId: 'm1', id: 'a1', content: 'long text '.repeat(60_000) });
    await until(() => mac.received.some(frame => frame.type === 'relay_history_changed'));

    expect(mac.received).toContainEqual(expect.objectContaining({ type: 'done', id: 'a1' }));
    expect(mac.received.some(frame => frame.type === 'error')).toBe(false);
  });

  // Story 2: A revoked Mac cannot get back in through the Cloud path
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC12
  // Catches: the Cloud relay accepting chat from a Mac revoked on the link
  it('refuses a revoked Mac on the Cloud path, inbound and outbound', async() => {
    imac.directory.revokeSilently('mac');
    await imac.handlers.handleScopedCommand({
      type: 'chat', conversationId: THREAD, relayRequest: 'r1', viewerId: 'mac', viewerKey: 'k', accountId: 'account-a',
      workspaceId: 'team-a', targetDeviceId: 'imac', userMessageId: 'm1', messages: [{ role: 'user', content: 'hi' }],
    } as any);
    expect(imac.scopedReplies).toContainEqual(expect.objectContaining({ type: 'error', reason: 'peer_revoked' }));
    expect(imac.accepted).toEqual([]);

    mac.directory.revokeSilently('imac');
    mac.link.revoke('imac');
    mac.host.dispose();
    const cloud = { send: vi.fn(async() => true) };
    const relay = Object.assign(mac.handlers, { pairedPeerKnown: () => true });
    const router = new RemoteChatTransportRouter(cloud as any, () => undefined, { resolveLink: () => mac.link, resolveRelay: () => relay as any });
    await expect(router.send(command('m2'))).resolves.toBe(false);
    expect(cloud.send).not.toHaveBeenCalled();
  });
});

describe('Mac-to-Mac chat with a one-way grant', () => {
  let root: string;
  let routes: ReturnType<typeof MemoryRoute.pair>;
  let mac: ReturnType<typeof machine<RealMacLink>>;
  let imac: ReturnType<typeof machine<RealMacLink>>;
  const page = { messages: [{ id: 'h1', role: 'assistant', content: 'earlier reply' }], nextCursor: 'next', hasMore: false };

  /** mac may use imac; imac may not use mac. */
  beforeEach(async() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'maclink-oneway-'));
    routes = MemoryRoute.pair('direct', 'mac', 'imac');
    const boot = async(side: 'mac' | 'imac', peerId: string, useThisMac: boolean) => {
      const journal = new LinkJournal(path.join(root, side, 'link.journal'));
      await journal.initialize();
      const end = side === 'mac' ? 0 : 1;
      routes[1 - end].incarnation = journal.incarnationId;
      const directory = new MemoryPeerDirectory([peerRecord(peerId, { grants: { useThisMac, thisMacCanUse: !useThisMac } })]);
      const link = new RealMacLink(directory, fakeAuthenticator, () => side, journal, new ManualClock(), [routes[end]]);
      return machine(link, peerId, directory, { page: async() => page });
    };
    mac = await boot('mac', 'imac', false);
    imac = await boot('imac', 'mac', true);
    MemoryRoute.up(...routes);
    await settle();
  });
  afterEach(async() => {
    MemoryRoute.down(...routes);
    await settle();
    for (const side of [mac, imac]) { side.viewer.dispose(); side.host.dispose(); await side.link.close() }
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Story G1: A Mac that was only given one-way access still gets the replies to what it asks
  // Asked: 2026-12-30 · Source: Coding Manager brief from the Epic A cross-company review (one-way grants)
  // Catches: the replies, live text and history coming back being refused as if the iMac were commanding this Mac
  it('returns the acknowledgement, live reply, final reply and history to the Mac that may use the other', async() => {
    await mac.viewer.send(command('m1'));
    await until(() => runs(imac).length === 1 && mac.received.some(frame => frame.type === 'ack'), 1_000);
    const reply = imac.replies.get(THREAD)!;
    await reply({ type: 'activity', conversationId: THREAD, clientRunId: 'm1', message: 'working on it' });
    await reply({ type: 'done', conversationId: THREAD, clientRunId: 'm1', id: 'a1', content: 'all done' });
    await until(() => mac.received.some(frame => frame.type === 'done'), 1_000);

    expect(mac.received).toContainEqual(expect.objectContaining({ type: 'activity', message: 'working on it' }));
    await expect(mac.viewer.history(THREAD, 'start', [], false)).resolves.toMatchObject({ status: 200, page: { messages: [{ id: 'h1' }] } });
  });

  // Story G1: The one-way grant does not work in the other direction
  // Asked: 2026-12-30 · Source: Coding Manager brief from the Epic A cross-company review (one-way grants)
  // Catches: the iMac running commands on this Mac, including when its own record wrongly says it may
  it('never runs a command sent by the Mac that was given no access', async() => {
    const back = { ...command('b1'), targetDeviceId: 'mac' };
    await expect(imac.viewer.send(back)).resolves.toBe(false);

    (imac.directory.records[0] as any).grants = { useThisMac: true, thisMacCanUse: true };
    await settle();
    await imac.viewer.send({ ...back, userMessageId: 'b2' });
    await settle(50);

    expect(mac.accepted).toEqual([]);
    expect(runs(mac)).toEqual([]);
  });
});

describe('Mac-to-Mac chat in the composer', () => {
  afterEach(() => vi.unstubAllGlobals());

  // Story 5: If a message to the iMac cannot be sent, Jonathon sees that and his words are kept, not resent behind his back
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC6; after reconnect the chat resubscribes and catches up (AC5)
  // Catches: a lost draft, a silent later send, or no catch-up after the iMac returns
  it('keeps a failed message as unsent, and resubscribes without resending when the iMac returns', async() => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key),
    });
    const { ChatController } = await import('@pkg/pages/chat/controller/ChatController');
    const { RemoteChatSession } = await import('@pkg/pages/chat/services/RemoteChatSession');
    const sent: any[] = [];
    let receive!: (frame: any) => void;
    let reachable = false;
    const peer = { deviceId: 'imac', name: 'iMac', online: true, route: 'direct', models: [{ providerId: 'p', modelId: 'm' }] };
    const chat = new ChatController();
    chat.thread.value = { ...chat.thread.value, remote: { accountId: 'account-a', workspaceId: 'team-a', threadId: THREAD, deviceId: 'imac', name: 'iMac' } };
    const session = new RemoteChatSession(chat, {
      connect:       async() => ({ accountId: 'account-a', workspaceId: 'team-a', deviceId: 'mac' }),
      send:          async(frame: any) => { sent.push(frame); return reachable || frame.type !== 'chat' },
      listen:        (listener: any) => { receive = listener; return () => undefined },
      history:       async() => ({ status: 404 }),
      pairedDevices: async() => [peer],
    } as any, () => undefined, () => true);
    session.mount();
    try {
      await session.refresh();
      const from = (type: string) => sent.find(frame => frame.type === type)!;
      receive({ type: 'relay_inventory_device', transport: 'mac-link', deviceId: 'imac', requestId: from('maclink_inventory').requestId,
        device: { id: 'imac', name: 'iMac', models: peer.models, source: 'mac-link' } });
      receive({ type: 'relay_inventory_complete', transport: 'mac-link', deviceId: 'imac', requestId: from('maclink_inventory').requestId });
      receive({ type: 'relay_inventory_complete', requestId: from('relay_inventory').requestId, offline: [] });
      receive({ type: 'relay_subscribed', conversationId: THREAD, deviceId: 'imac', subscriptionId: from('relay_subscribe').subscriptionId });
      await until(() => session.status.value === 'Connected' || session.status.value.startsWith('Connected'));
      session.model.value = peer.models[0];
      await session.sendDraft('keep these words');

      expect(chat.messages.value).toContainEqual(expect.objectContaining({ text: 'keep these words', delivery: 'failed' }));
      expect(session.note.value).toContain('Not sent');

      receive({ type: 'viewer_disconnected', transport: 'mac-link', deviceId: 'imac' });
      expect(session.status.value).toBe('Offline');
      reachable = true;
      const before = sent.length;
      receive({ type: 'mac_link_peer_online', deviceId: 'imac' });
      await until(() => sent.slice(before).some(frame => frame.type === 'relay_subscribe'));
      await settle();

      expect(sent.filter(frame => frame.type === 'chat')).toHaveLength(1);
    } finally {
      session.dispose();
      chat.dispose();
    }
  });
});

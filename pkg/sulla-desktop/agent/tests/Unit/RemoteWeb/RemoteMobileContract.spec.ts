// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import http from 'node:http';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { RemoteAccessAuth, type RemoteAuthState, type RemoteAuthStorage } from '@pkg/main/remoteWeb/RemoteAccessAuth';
import { RemoteAccessServer } from '@pkg/main/remoteWeb/RemoteAccessServer';
import { RemoteChatBridge, type RemoteAgentChannel, type RemoteDecisionBroker } from '@pkg/main/remoteWeb/RemoteChatBridge';
import { RemoteTabRegistry } from '@pkg/main/remoteWeb/RemoteTabRegistry';
import type { TailscaleStatusSnapshot } from '@pkg/shared/remoteAccess';

vi.mock('@pkg/main/cloud/cloudFetch', () => ({ isCloudSignedIn: async() => true, cloudFetch: vi.fn() }));
vi.mock('@pkg/main/deviceIdentity', () => ({
  getDesktopDeviceMetadata: async() => ({ deviceId: 'device-1', name: 'Synthetic Mac', token: 'synthetic-secret', accessToken: 'synthetic-secret' }),
}));

class MemoryStorage implements RemoteAuthStorage {
  data: RemoteAuthState | null = null;
  async load() { return this.data }
  async save(state: RemoteAuthState) { this.data = state }
}

class FakeChannel implements RemoteAgentChannel {
  sent: { type?: unknown }[] = [];
  private handlers: ((msg: { type: string; data?: unknown }) => void)[] = [];
  connect(): void {}
  isConnected(): boolean { return true }
  onMessage(_channel: string, handler: (msg: { type: string; data?: unknown }) => void): void { this.handlers.push(handler) }
  send(_channel: string, payload: Record<string, unknown>): void { this.sent.push(payload) }
  inbound(type: string, data: Record<string, unknown>): void {
    for (const handler of this.handlers) handler({ type, data });
  }
}

let server: RemoteAccessServer | null = null;
let socket: WebSocket | null = null;

afterEach(async() => {
  socket?.terminate();
  await server?.stop();
  server = null;
});

const HOST = 'seths-mac.acct-test.n.sulladesktop.com:8443';
const base = {
  Host:                   HOST,
  Origin:                 `https://${ HOST }`,
  'X-Forwarded-Proto':    'https',
  'Tailscale-User-Login': 'seth@example.com',
};

async function start(broker: RemoteDecisionBroker = { listPending: async() => [], resolve: async() => ({ accepted: true }) }) {
  const auth = new RemoteAccessAuth(new MemoryStorage());

  await auth.initialize();
  auth.setTailscaleContext('seths-mac.acct-test.n.sulladesktop.com', 'seth@example.com');
  const tabs = new RemoteTabRegistry({ sendCommand: () => true });
  const channel = new FakeChannel();
  const chat = new RemoteChatBridge(
    () => channel,
    { isReady: () => true, listRecentChats: async() => [], loadThreadMessages: async() => [], updateTitle: async() => undefined },
    broker,
    { listAgents: async() => [] },
    tabs,
    { acquire: () => undefined, release: () => undefined },
  );

  server = new RemoteAccessServer({
    auth,
    tabs,
    chat,
    staticDir:          path.resolve(process.cwd(), 'pkg/sulla-desktop/remote-web'),
    getTailscaleStatus: () => ({ dnsName: 'seths-mac.acct-test.n.sulladesktop.com' }) as TailscaleStatusSnapshot,
    getAppVersion:      () => '1.0.0-test',
  });
  const port = await server.start(0);
  let cookie = '';
  const request = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        method,
        path:     url,
        headers:  {
          ...base,
          ...(cookie ? { Cookie: cookie } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...headers,
        },
      }, (res) => {
        let text = '';

        res.on('data', chunk => { text += String(chunk) });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, json: text ? JSON.parse(text) : null }));
      });

      req.on('error', reject);
      req.end(payload);
    });
  const pair = async() => {
    const paired = await request('POST', '/api/remote/v1/auth/pair', { token: auth.getPairingToken(), deviceName: 'Test Phone' });

    expect(paired.status).toBe(200);
    cookie = String(paired.headers['set-cookie']?.[0]).split(';')[0];
  };
  const events: { type: string; threadId?: string }[] = [];
  const listen = async() => {
    socket = new WebSocket(`ws://127.0.0.1:${ port }/ws/remote/v1`, { headers: { ...base, Cookie: cookie } });
    socket.on('message', data => events.push(JSON.parse(String(data))));
    await new Promise<void>((resolve, reject) => { socket!.once('open', () => resolve()); socket!.once('error', reject) });
  };
  // A ping round trip proves every event emitted before it has been delivered.
  const terminal = async() => {
    await new Promise<void>((resolve) => { socket!.once('pong', () => resolve()); socket!.ping() });
    return events.filter(event => event.type === 'chat.done' || event.type === 'chat.error');
  };

  return { request, pair, listen, terminal, channel, events };
}

describe('mobile run completion', () => {
  // Story: The phone learns that each run ended exactly once, so it never shows a doubled failure
  // Asked: 2026-12-30 · Source: Epic D asks (PR #4855), every run ends with exactly one chat.done or chat.error
  // Catches: the Desktop's abort acknowledgement adding a second terminal event after a phone Stop
  it('sends one terminal event when the phone stops a run and the Desktop confirms the abort', async() => {
    const t = await start();

    await t.pair();
    await t.listen();
    await t.request('POST', '/api/remote/v1/threads/thread_1/messages', { content: 'synthetic question' });
    await t.request('POST', '/api/remote/v1/threads/thread_1/stop', {});
    t.channel.inbound('transfer_data', { content: 'graph_execution_aborted', stopReason: 'stopped', thread_id: 'thread_1' });

    expect(await t.terminal()).toHaveLength(1);
  });

  // Story: A failed Desktop-started run reaches the phone as one failure
  // Asked: 2026-12-30 · Source: Epic D asks (PR #4855)
  // Catches: the error bubble and the following completion frame each producing a chat.error
  it('sends one terminal event when a Desktop-started run fails', async() => {
    const t = await start();

    await t.pair();
    await t.listen();
    t.channel.inbound('assistant_message', { kind: 'error', content: 'Agent error: synthetic', thread_id: 'thread_2' });
    t.channel.inbound('transfer_data', { content: 'graph_execution_complete', stopReason: 'error', thread_id: 'thread_2' });

    expect(await t.terminal()).toHaveLength(1);
  });

  // Story: A successful run reaches the phone as one completion
  // Asked: 2026-12-30 · Source: Epic D asks (PR #4855)
  // Catches: a run that never completes on the phone
  it('sends one chat.done when an accepted run completes', async() => {
    const t = await start();

    await t.pair();
    await t.listen();
    await t.request('POST', '/api/remote/v1/threads/thread_3/messages', { content: 'synthetic question' });
    t.channel.inbound('transfer_data', { content: 'graph_execution_complete', stopReason: null, thread_id: 'thread_3' });

    expect((await t.terminal()).map(event => event.type)).toEqual(['chat.done']);
  });
});

describe('mobile API', () => {
  // Story: A retried send from the phone is not delivered to the agent twice
  // Asked: 2026-12-30 · Source: Epic D asks (PR #4855), Idempotency-Key
  // Catches: duplicate agent messages on retry, or a reused key silently accepting a different message
  it('replays the same keyed send once and rejects the key with a different body', async() => {
    const t = await start();

    await t.pair();
    const headers = { 'Idempotency-Key': 'retry-1' };
    const url = '/api/remote/v1/threads/thread_1/messages';
    const first = await t.request('POST', url, { content: 'once' }, headers);
    const replay = await t.request('POST', url, { content: 'once' }, headers);
    const reused = await t.request('POST', url, { content: 'different' }, headers);

    expect(replay.json.runId).toBe(first.json.runId);
    expect(reused.status).toBe(409);
    expect(t.channel.sent.filter(payload => payload.type === 'user_message')).toHaveLength(1);
  });

  // Story: Jonathon can defer a decision from the phone and sees when that is not possible
  // Asked: 2026-12-30 · Source: Epic D asks (PR #4855), decisions resolve accepts deferred
  // Catches: the route rejecting deferred, or a refused deferral reported as success
  it('passes deferred through and answers 409 when it is refused', async() => {
    const t = await start({
      listPending: async() => [],
      resolve:     async input => ({ accepted: input.action === 'deferred' && input.id === 'saved-1' }),
    });

    await t.pair();
    const saved = await t.request('POST', '/api/remote/v1/decisions/saved-1/resolve', { action: 'deferred', conversationId: 'thread_1' });
    const legacy = await t.request('POST', '/api/remote/v1/decisions/legacy-1/resolve', { action: 'deferred', conversationId: 'thread_1' });

    expect(saved.status).toBe(200);
    expect(legacy.status).toBe(409);
  });

  // Story: Only a paired phone learns which Mac it is talking to, and never gets credentials
  // Asked: 2026-12-30 · Source: Epic D asks (PR #4855), GET /api/remote/v1/device
  // Catches: the device identity open to unpaired callers, or a token in the response
  it('requires a paired session for device info and returns no credentials', async() => {
    const t = await start();
    const anonymous = await t.request('GET', '/api/remote/v1/device');

    await t.pair();
    const paired = await t.request('GET', '/api/remote/v1/device');

    expect(anonymous.status).toBe(401);
    expect(paired.json.deviceId).toBe('device-1');
    expect(JSON.stringify(paired.json)).not.toContain('synthetic-secret');
  });

  // Story: A phone retry after a server failure actually runs the action again
  // Asked: 2026-12-30 · Source: Epic D asks (PR #4855), Idempotency-Key; final review fix list
  // Catches: a thrown or 5xx outcome being cached and replayed for 24 hours
  it('does not cache a thrown or 5xx outcome under the idempotency key', async() => {
    let attempts = 0;
    const t = await start({
      listPending: async() => [],
      resolve:     async() => {
        if (++attempts === 1) throw new Error('synthetic outage');
        return { accepted: true };
      },
    });

    await t.pair();
    const resolve = () => t.request('POST', '/api/remote/v1/decisions/saved-1/resolve', { action: 'approved', conversationId: 'thread_1' }, { 'Idempotency-Key': 'thrown-1' });

    expect((await resolve()).status).toBe(500);
    expect((await resolve()).status).toBe(200);

    const send = t.channel.send.bind(t.channel);

    t.channel.send = () => { throw new Error('synthetic outage') };
    const stop = () => t.request('POST', '/api/remote/v1/threads/thread_1/stop', {}, { 'Idempotency-Key': 'stop-1' });

    expect((await stop()).status).toBe(500);
    t.channel.send = send;
    expect((await stop()).status).toBe(200);
  });

  // Story: The phone keeps the user's message and shows the failure as its own entry
  // Asked: 2026-12-30 · Source: Epic D asks (PR #4855); final review fix list
  // Catches: the error entry reusing the user message id and replacing the message on the phone
  it('gives a failed run an error entry id distinct from the user message', async() => {
    const t = await start();

    await t.pair();
    const sent = await t.request('POST', '/api/remote/v1/threads/thread_4/messages', { content: 'synthetic question' });
    t.channel.inbound('transfer_data', { content: 'graph_execution_complete', stopReason: 'error', thread_id: 'thread_4' });
    const history = await t.request('GET', '/api/remote/v1/threads/thread_4/messages');
    const ids = history.json.messages.map((message: { id: string }) => message.id);

    expect(ids).toContain(sent.json.runId);
    expect(ids).toContain(`rlive_error_${ sent.json.runId }`);
  });

  // Story: Deferring from the phone keeps the decision open instead of showing it as resolved
  // Asked: 2026-12-30 · Source: Epic D asks (PR #4855); final review fix list
  // Catches: a deferral broadcast as decision.resolved, removing the card from the phone
  it('broadcasts decision.deferred, not decision.resolved, for a deferral', async() => {
    const t = await start();

    await t.pair();
    await t.listen();
    await t.request('POST', '/api/remote/v1/decisions/saved-1/resolve', { action: 'deferred', conversationId: 'thread_1' });
    await t.terminal();
    const types = t.events.map(event => event.type);

    expect(types).toContain('decision.deferred');
    expect(types).not.toContain('decision.resolved');
  });
});

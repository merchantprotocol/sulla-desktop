// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import http from 'node:http';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { RemoteAccessAuth, type RemoteAuthState, type RemoteAuthStorage } from '@pkg/main/remoteWeb/RemoteAccessAuth';
import { RemoteAccessServer } from '@pkg/main/remoteWeb/RemoteAccessServer';
import {
  RemoteChatBridge,
  type RemoteAgentChannel,
  type RemoteAgentsCatalog,
  type RemoteDecisionBroker,
  type RemoteHistoryStore,
  type RemoteSleepHold,
} from '@pkg/main/remoteWeb/RemoteChatBridge';
import { RemoteTabRegistry } from '@pkg/main/remoteWeb/RemoteTabRegistry';
import type { RemoteChatMessage, RemoteTabCommand, TailscaleStatusSnapshot } from '@pkg/shared/remoteAccess';

class MemoryStorage implements RemoteAuthStorage {
  data: RemoteAuthState | null = null;
  async load() { return this.data; }
  async save(state: RemoteAuthState) { this.data = state; }
}

class FakeChannel implements RemoteAgentChannel {
  sent: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  private handlers = new Map<string, Array<(msg: { type: string; data?: unknown }) => void>>();

  connect(): void {}
  isConnected(): boolean { return true; }
  onMessage(channel: string, handler: (msg: { type: string; data?: unknown }) => void): void {
    const list = this.handlers.get(channel) ?? [];
    list.push(handler);
    this.handlers.set(channel, list);
  }
  send(channel: string, payload: Record<string, unknown>): void {
    this.sent.push({ channel, payload });
  }
  emitInbound(channel: string, msg: { type: string; data?: unknown }): void {
    for (const h of this.handlers.get(channel) ?? []) h(msg);
  }
}

function httpRequest(
  port: number,
  method: string,
  reqPath: string,
  options: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path:     reqPath,
      method,
      headers:  {
        Host: `127.0.0.1:${ port }`,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
        ...(options.headers ?? {}),
      },
    }, (res) => {
      let text = '';
      res.on('data', chunk => { text += String(chunk); });
      res.on('end', () => {
        let json: any = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = text; }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('RemoteAccessServer end-to-end loopback flow', () => {
  let activeServer: RemoteAccessServer | null = null;

  afterEach(async() => {
    if (activeServer) {
      await activeServer.stop();
      activeServer = null;
    }
  });

  it('pairs, verifies 4-point diagnostics, controls chat tabs, streams messages, and disconnects on revoke', async() => {
    const auth = new RemoteAccessAuth(new MemoryStorage());
    await auth.initialize();
    auth.setTailscaleContext('seths-mac.tail1234.ts.net', 'seth@example.com');

    const dispatchedCommands: RemoteTabCommand[] = [];
    let tabsRef: RemoteTabRegistry;
    tabsRef = new RemoteTabRegistry({
      sendCommand: (cmd) => {
        dispatchedCommands.push(cmd);
        queueMicrotask(() => {
          if (cmd.action === 'open-chat') {
            tabsRef.handleCommandResult({ commandId: cmd.commandId, ok: true, tabId: 'tab-new-1', threadId: cmd.threadId });
          } else {
            tabsRef.handleCommandResult({ commandId: cmd.commandId, ok: true, tabId: cmd.tabId });
          }
        });
        return true;
      },
    });
    tabsRef.updateSnapshot({
      windowKey:   'main',
      activeTabId: 'tab-1',
      updatedAt:   Date.now(),
      tabs:        [{
        tabId:           'tab-1',
        title:           'Existing Tab',
        backendThreadId: 'thread_existing_1',
        chatThreadId:    'chat_1',
        active:          true,
        pinned:          false,
        agentId:         'sulla-desktop',
        running:         false,
        lastAccessedAt:  Date.now(),
      }],
    });

    const channel = new FakeChannel();
    const persistedMessages: RemoteChatMessage[] = [
      { id: 'm1', role: 'user', kind: 'user', content: 'Earlier question', createdAt: 1000 },
    ];
    const history: RemoteHistoryStore = {
      isReady:            () => true,
      listRecentChats:    async() => [],
      loadThreadMessages: async() => persistedMessages,
      updateTitle:        async() => undefined,
    };
    const decisions: RemoteDecisionBroker = {
      listPending: async() => [],
      resolve:     async() => ({ accepted: true }),
    };
    const agents: RemoteAgentsCatalog = {
      listAgents: async() => [{ id: 'sulla-desktop', name: 'Sulla (Default)' }],
    };
    const sleepHolds = new Set<string>();
    const sleepHold: RemoteSleepHold = {
      acquire: key => { sleepHolds.add(key); },
      release: key => { sleepHolds.delete(key); },
    };

    const chat = new RemoteChatBridge(() => channel, history, decisions, agents, tabsRef, sleepHold);
    const tsSnapshot: TailscaleStatusSnapshot = {
      installed:          true,
      binaryPath:         '/usr/local/bin/tailscale',
      backendState:       'Running',
      connected:          true,
      dnsName:            'seths-mac.tail1234.ts.net',
      tailnetName:        'seth.ts.net',
      tailscaleIp:        '100.64.0.12',
      tailscaleUserLogin: 'seth@example.com',
      authUrl:            null,
      httpsCertsEnabled:  true,
      serveActive:        true,
      servePort:          8443,
      serveTarget:        'http://127.0.0.1:6125',
      serveConflict:      null,
      serveUrl:           'https://seths-mac.tail1234.ts.net:8443',
      reachabilityOk:     true,
      reachabilityError:  null,
      checkedAt:          new Date().toISOString(),
      issues:             [],
    };

    activeServer = new RemoteAccessServer({
      auth,
      tabs:               tabsRef,
      chat,
      staticDir:          path.resolve(process.cwd(), 'pkg/sulla-desktop/remote-web'),
      getTailscaleStatus: () => tsSnapshot,
      getAppVersion:      () => '1.0.0-test',
    });

    const port = await activeServer.start(0);

    // 1. Public health works; protected tabs return 401
    const health = await httpRequest(port, 'GET', '/api/remote/v1/health');
    expect(health.status).toBe(200);
    expect(health.json.ok).toBe(true);

    const unauthTabs = await httpRequest(port, 'GET', '/api/remote/v1/tabs');
    expect(unauthTabs.status).toBe(401);

    // 2. Pair with Tailscale headers
    const tsHeaders = {
      Host:                   'seths-mac.tail1234.ts.net:8443',
      'X-Forwarded-Proto':    'https',
      'Tailscale-User-Login': 'seth@example.com',
    };
    const paired = await httpRequest(port, 'POST', '/api/remote/v1/auth/pair', {
      headers: tsHeaders,
      body:    { token: auth.getPairingToken(), deviceName: 'Seth iPhone' },
    });
    expect(paired.status).toBe(200);
    const setCookie = String(paired.headers['set-cookie']?.[0] ?? '');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    const cookie = setCookie.split(';')[0];
    const authHeaders = { ...tsHeaders, Cookie: cookie };

    // 3. Diagnostics confirm Tailscale + Session + Runtime
    const diag = await httpRequest(port, 'GET', '/api/remote/v1/diagnostics', { headers: authHeaders });
    expect(diag.status).toBe(200);
    expect(diag.json.tailscale.viaHttps).toBe(true);
    expect(diag.json.tailscale.loginMatched).toBe(true);
    expect(diag.json.session.authenticated).toBe(true);
    expect(diag.json.runtime.openChatTabs).toBe(1);

    // 4. Open WebSocket & verify hello + ping/pong
    const ws = new WebSocket(`ws://127.0.0.1:${ port }/ws/remote/v1`, { headers: authHeaders });
    const received: any[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.on('message', (raw) => {
        const parsed = JSON.parse(String(raw));
        received.push(parsed);
        if (parsed.type === 'hello') resolve();
      });
    });
    expect(received[0].tabs).toHaveLength(1);
    expect(received[0].tabs[0].title).toBe('Existing Tab');

    const pongPromise = new Promise<any>((resolve) => {
      const handler = (raw: any) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.type === 'pong') { ws.off('message', handler); resolve(parsed); }
      };
      ws.on('message', handler);
    });
    ws.send(JSON.stringify({ type: 'ping', id: 'p1' }));
    expect((await pongPromise).id).toBe('p1');

    // 5. Create new chat tab & focus existing tab
    const created = await httpRequest(port, 'POST', '/api/remote/v1/tabs/chat', {
      headers: authHeaders,
      body:    { title: 'Remote Task' },
    });
    expect(created.status).toBe(201);
    expect(created.json.tabId).toBe('tab-new-1');
    expect(created.json.threadId).toMatch(/^thread_/);
    expect(dispatchedCommands.some(c => c.action === 'open-chat')).toBe(true);

    const focused = await httpRequest(port, 'POST', '/api/remote/v1/tabs/tab-1/focus', { headers: authHeaders });
    expect(focused.status).toBe(200);

    // 6. Send message & verify live streaming frames + sleep hold cleanup
    const sent = await httpRequest(port, 'POST', '/api/remote/v1/threads/thread_existing_1/messages', {
      headers: authHeaders,
      body:    { content: 'Hello from Tailscale!' },
    });
    expect(sent.status).toBe(202);
    expect(channel.sent.some(s => s.payload.type === 'user_message')).toBe(true);
    expect(sleepHolds.has('remote-web:thread_existing_1')).toBe(true);

    const donePromise = new Promise<any>((resolve) => {
      const handler = (raw: any) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.type === 'chat.done') { ws.off('message', handler); resolve(parsed); }
      };
      ws.on('message', handler);
    });
    channel.emitInbound('sulla-desktop', { type: 'assistant_message', data: { thread_id: 'thread_existing_1', kind: 'streaming', content: 'Working on it' } });
    channel.emitInbound('sulla-desktop', { type: 'assistant_message', data: { thread_id: 'thread_existing_1', kind: 'progress', content: 'All set!' } });
    channel.emitInbound('sulla-desktop', { type: 'transfer_data', data: { thread_id: 'thread_existing_1', content: 'graph_execution_complete' } });
    const done = await donePromise;
    expect(done.content).toBe('All set!');
    expect(sleepHolds.has('remote-web:thread_existing_1')).toBe(false);

    // 7. Revoking session closes the live WebSocket with code 4001
    const closedPromise = new Promise<number>((resolve) => {
      ws.once('close', code => resolve(code));
    });
    const sessionId = paired.json.session.sessionId;
    await auth.revokeSession(sessionId);
    activeServer.disconnectSession(sessionId);
    expect(await closedPromise).toBe(4001);
  });
});

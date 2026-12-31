// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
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
import { RemoteThreadStateEnricher } from '@pkg/main/remoteWeb/RemoteThreadStateEnricher';
import type { RemoteChatMessage, RemoteChatTabSummary, RemotePendingDecision, RemoteTabCommand, TailscaleStatusSnapshot } from '@pkg/shared/remoteAccess';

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
    auth.setTailscaleContext('seths-mac.acct-test.n.sulladesktop.com', 'acct-test@sulla');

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
      dnsName:            'seths-mac.acct-test.n.sulladesktop.com',
      tailnetName:        'acct-test',
      tailscaleIp:        '100.64.0.12',
      tailscaleUserLogin: 'acct-test@sulla',
      authUrl:            null,
      httpsCertsEnabled:  true,
      serveActive:        true,
      servePort:          8443,
      serveTarget:        'http://127.0.0.1:6125',
      serveConflict:      null,
      serveUrl:           'https://seths-mac.acct-test.n.sulladesktop.com:8443',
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
    const boundAddress = (activeServer as unknown as { server: http.Server | null }).server?.address();
    expect(boundAddress && typeof boundAddress !== 'string' ? boundAddress.address : null).toBe('127.0.0.1');

    // 1. Public health works; protected tabs return 401
    const health = await httpRequest(port, 'GET', '/api/remote/v1/health');
    expect(health.status).toBe(200);
    expect(health.json.ok).toBe(true);

    const unauthTabs = await httpRequest(port, 'GET', '/api/remote/v1/tabs');
    expect(unauthTabs.status).toBe(401);

    // 2. Pair with Tailscale headers
    const tsHeaders = {
      Host:                   'seths-mac.acct-test.n.sulladesktop.com:8443',
      Origin:                 'https://seths-mac.acct-test.n.sulladesktop.com:8443',
      'X-Forwarded-Proto':    'https',
      'Tailscale-User-Login': 'acct-test@sulla',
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

  // risk: permissions — cross-site WebSocket hijacking and CSRF from another *.n.sulladesktop.com origin
  it('rejects a paired cookie presented from another Sulla network origin on the WS upgrade and on POST stop', async() => {
    const auth = new RemoteAccessAuth(new MemoryStorage());
    await auth.initialize();
    auth.setTailscaleContext('seths-mac.acct-test.n.sulladesktop.com', 'acct-test@sulla');
    const tabs = new RemoteTabRegistry({ sendCommand: () => true });
    const channel = new FakeChannel();
    const chat = new RemoteChatBridge(
      () => channel,
      { isReady: () => true, listRecentChats: async() => [], loadThreadMessages: async() => [], updateTitle: async() => undefined },
      { listPending: async() => [], resolve: async() => ({ accepted: true }) },
      { listAgents: async() => [] },
      tabs,
      { acquire: () => undefined, release: () => undefined },
    );
    activeServer = new RemoteAccessServer({
      auth,
      tabs,
      chat,
      staticDir:          path.resolve(process.cwd(), 'pkg/sulla-desktop/remote-web'),
      getTailscaleStatus: () => ({ dnsName: 'seths-mac.acct-test.n.sulladesktop.com' }) as TailscaleStatusSnapshot,
      getAppVersion:      () => '1.0.0-test',
    });
    const port = await activeServer.start(0);

    const goodOrigin = 'https://seths-mac.acct-test.n.sulladesktop.com:8443';
    const base = {
      Host:                   'seths-mac.acct-test.n.sulladesktop.com:8443',
      'X-Forwarded-Proto':    'https',
      'Tailscale-User-Login': 'acct-test@sulla',
    };
    const paired = await httpRequest(port, 'POST', '/api/remote/v1/auth/pair', {
      headers: { ...base, Origin: goodOrigin },
      body:    { token: auth.getPairingToken(), deviceName: 'Seth iPhone' },
    });
    expect(paired.status).toBe(200);
    const cookie = String(paired.headers['set-cookie']?.[0] ?? '').split(';')[0];

    const upgradeStatus = (headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${ port }/ws/remote/v1`, { headers });
      ws.once('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); ws.terminate(); });
      ws.once('open', () => { resolve(101); ws.close(); });
      ws.once('error', (err) => { if (!String(err).includes('Unexpected server response')) reject(err); });
    });

    // Attacker page on another node in the same tailnet
    const evil = 'https://other.acct-test.n.sulladesktop.com';
    expect(await upgradeStatus({ ...base, Cookie: cookie, Origin: evil })).toBe(403);
    expect(await upgradeStatus({ ...base, Cookie: cookie, Origin: `${ evil }:8443` })).toBe(403);
    expect(await upgradeStatus({ ...base, Cookie: cookie })).toBe(403);
    expect(await upgradeStatus({ ...base, Cookie: cookie, Origin: goodOrigin })).toBe(101);

    const stopEvil = await httpRequest(port, 'POST', '/api/remote/v1/threads/thread_1/stop', { headers: { ...base, Cookie: cookie, Origin: evil } });
    expect(stopEvil.status).toBe(403);
    const stopNoOrigin = await httpRequest(port, 'POST', '/api/remote/v1/threads/thread_1/stop', { headers: { ...base, Cookie: cookie } });
    expect(stopNoOrigin.status).toBe(403);
    const logoutEvil = await httpRequest(port, 'POST', '/api/remote/v1/auth/logout', { headers: { ...base, Cookie: cookie, Origin: evil } });
    expect(logoutEvil.status).toBe(403);
    expect(auth.listSessions()).toHaveLength(1);

    // Same request from the real origin is accepted
    const stopOk = await httpRequest(port, 'POST', '/api/remote/v1/threads/thread_1/stop', { headers: { ...base, Cookie: cookie, Origin: goodOrigin } });
    expect(stopOk.status).not.toBe(403);
    expect(stopOk.status).not.toBe(401);

    // PWA shell is served with a strict CSP and cannot be framed
    const shell = await httpRequest(port, 'GET', '/', { headers: { Host: 'seths-mac.acct-test.n.sulladesktop.com:8443' } });
    expect(shell.status).toBe(200);
    expect(String(shell.headers['content-security-policy'])).toContain("script-src 'self'");
    expect(String(shell.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
    expect(shell.headers['x-frame-options']).toBe('DENY');
  });

  it('preserves live running/waiting activity and statusDetail while pending decisions exist', async() => {
    const decisions: RemotePendingDecision[] = [
      { id: 'q1', kind: 'question', conversationId: 't_live', title: 'Deploy v1.6?', createdAtMs: 1_000 },
      { id: 'q2', kind: 'question', conversationId: 't_wait', title: 'Run migration?', createdAtMs: 2_000 },
    ];
    const enricher = new RemoteThreadStateEnricher(
      async() => decisions,
      () => new Set(['t_live']),
      {
        async inspectThread({ chatThreadId }) {
          if (chatThreadId === 't_wait') return { state: 'waiting', label: 'Waiting on 2 agents', detail: 'Coding Manager, QA' };
          if (chatThreadId === 't_live') return { state: 'working', label: 'Working', detail: 'Streaming response' };
          return { state: 'idle', label: 'Inactive' };
        },
      },
    );
    const tabs: RemoteChatTabSummary[] = [
      { tabId: 'tab_live', title: 'Live', backendThreadId: 't_live', chatThreadId: 't_live', active: true, pinned: false, agentId: 'sulla-desktop', running: false, lastAccessedAt: 10 },
      { tabId: 'tab_wait', title: 'Waiting', backendThreadId: 't_wait', chatThreadId: 't_wait', active: false, pinned: false, agentId: 'sulla-desktop', running: false, lastAccessedAt: 10 },
    ];

    const enriched = await enricher.enrich(tabs);
    expect(enriched[0].running).toBe(true);
    expect(enriched[0].activityState).toBe('working');
    expect(enriched[0].activityLabel).toContain('1 pending');
    expect(enriched[0].pendingDecisionCount).toBe(1);
    expect(enriched[0].statusDetail).toBe('Streaming response');

    expect(enriched[1].running).toBe(false);
    expect(enriched[1].activityState).toBe('needs_you');
    expect(enriched[1].activityLabel).toBe('Waiting on 2 agents · 1 pending');
    expect(enriched[1].pendingDecisionCount).toBe(1);
    expect(enriched[1].statusDetail).toBe('Coding Manager, QA');
  });

  it('prunes pending questions older than the latest user message and tracks statusReport', async() => {
    const channel = new FakeChannel();
    const pending: RemotePendingDecision[] = [
      { id: 'q-old', kind: 'question', conversationId: 't_1', title: 'Old holdover', createdAtMs: 1_000 },
      { id: 'a-old', kind: 'approval', conversationId: 't_1', title: 'Real approval', createdAtMs: 1_000 },
    ];
    const bridge = new RemoteChatBridge(
      () => channel,
      { isReady: () => true, listRecentChats: async() => [], loadThreadMessages: async() => [], updateTitle: async() => undefined },
      { listPending: async() => pending, resolve: async() => ({ accepted: true }) },
      { listAgents: async() => [] },
      new RemoteTabRegistry({ sendCommand: () => true }),
      { acquire: () => undefined, release: () => undefined },
    );
    bridge.ensureStarted();

    await bridge.sendMessage({ threadId: 't_1', content: 'Moved on to v1.6' });
    channel.emitInbound('sulla-desktop', {
      type: 'assistant_message',
      data: { thread_id: 't_1', activity: { kind: 'status_report' }, content: 'Stage 21 running' },
    });

    const filtered = await bridge.listPendingDecisions();
    expect(filtered.map(d => d.id)).toEqual(['a-old']);

    const msgs = await bridge.getThreadMessages('t_1');
    expect(msgs.statusReport).toBe('Stage 21 running');
  });

  it('excludes persisted-superseded questions from both listPendingDecisions and enrichTabs', async() => {
    const channel = new FakeChannel();
    const pending: RemotePendingDecision[] = [
      { id: 'q-stale-db', kind: 'question', conversationId: 'chat_cs', displayConversationId: 'thread_cs', title: 'Run remote D1 migration?', createdAtMs: 1_000 },
      { id: 'q-fresh-db', kind: 'question', conversationId: 'chat_other', displayConversationId: 'thread_other', title: 'Approve deploy?', createdAtMs: 3_000 },
    ];
    const tabs = new RemoteTabRegistry({ sendCommand: () => true });
    tabs.updateSnapshot({
      windowKey:   'main',
      activeTabId: 'tab_cs',
      updatedAt:   Date.now(),
      tabs:        [
        {
          tabId:           'tab_cs',
          title:           'CardSniper',
          backendThreadId: 'thread_cs',
          chatThreadId:    'chat_cs',
          active:          true,
          pinned:          false,
          agentId:         'sulla-desktop',
          running:         false,
          lastAccessedAt:  100,
        },
        {
          tabId:           'tab_other',
          title:           'Release',
          backendThreadId: 'thread_other',
          chatThreadId:    'chat_other',
          active:          false,
          pinned:          false,
          agentId:         'sulla-desktop',
          running:         false,
          lastAccessedAt:  90,
        },
      ],
    });
    const bridge = new RemoteChatBridge(
      () => channel,
      {
        isReady:                       () => true,
        listRecentChats:               async() => [],
        loadThreadMessages:            async() => [],
        getLatestUserMessageTimestamp: async(ids) => ids.includes('thread_cs') ? 2_000 : 1_500,
        updateTitle:                   async() => undefined,
      },
      { listPending: async() => pending, resolve: async() => ({ accepted: true }) },
      { listAgents: async() => [] },
      tabs,
      { acquire: () => undefined, release: () => undefined },
    );

    const filtered = await bridge.listPendingDecisions();
    expect(filtered.map(d => d.id)).toEqual(['q-fresh-db']);

    const enriched = await bridge.enrichTabs(tabs.listTabs(bridge.getRunningThreadIds()));
    expect(enriched[0].activityState).toBe('idle');
    expect(enriched[0].pendingDecisionCount).toBe(0);
    expect(enriched[1].activityState).toBe('needs_you');
    expect(enriched[1].pendingDecisionCount).toBe(1);
  });

  it('deduplicates liveBufferByThread against the full persisted tail even with >80 interleaved trace rows', async() => {
    const channel = new FakeChannel();
    const persisted: RemoteChatMessage[] = [];
    const bridge = new RemoteChatBridge(
      () => channel,
      {
        isReady:            () => true,
        listRecentChats:    async() => [],
        loadThreadMessages: async() => [...persisted],
        updateTitle:        async() => undefined,
      },
      { listPending: async() => [], resolve: async() => ({ accepted: true }) },
      { listAgents: async() => [] },
      new RemoteTabRegistry({ sendCommand: () => true }),
      { acquire: () => undefined, release: () => undefined },
    );
    bridge.ensureStarted();

    const baseTs = Date.now() - 120_000;
    await bridge.sendMessage({ threadId: 't_1', content: '50 total scans' });
    channel.emitInbound('sulla-desktop', {
      type: 'assistant_message',
      data: { thread_id: 't_1', kind: 'streaming', content: 'First progress update' },
    });
    channel.emitInbound('sulla-desktop', {
      type: 'assistant_message',
      data: { thread_id: 't_1', kind: 'streaming_complete', replyDisposition: 'interim', content: '' },
    });

    // Simulate Postgres having persisted the user message, assistant message, AND >100 subsequent trace/conv rows
    persisted.push(
      { id: 'rmsg_persisted_50', role: 'user', kind: 'user', content: '50 total scans', createdAt: Date.now() },
      { id: 'pg_first_update', role: 'assistant', kind: 'sulla', content: 'First progress update', createdAt: Date.now() },
      { id: 'pg_done_old', role: 'user', kind: 'user', content: 'Done', createdAt: baseTs },
    );
    for (let i = 0; i < 105; i++) {
      persisted.push({
        id:        `pg_trace_${ i }`,
        role:      'tool',
        kind:      'tool',
        content:   `Running command ${ i }`,
        createdAt: baseTs + 10_000 + i * 100,
      });
    }
    persisted.push({ id: 'pg_latest', role: 'assistant', kind: 'sulla', content: 'Latest update at tail', createdAt: Date.now() });

    const thread = await bridge.getThreadMessages('t_1');
    const scanMsgs = thread.messages.filter(m => m.content === '50 total scans');
    const firstMsgs = thread.messages.filter(m => m.content === 'First progress update');
    expect(scanMsgs).toHaveLength(1);
    expect(firstMsgs).toHaveLength(1);
    expect(thread.messages.at(-1)?.content).toBe('Latest update at tail');
  });
});

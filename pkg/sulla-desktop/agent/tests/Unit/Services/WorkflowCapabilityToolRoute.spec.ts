// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: a workflow run's capability only opens the tool it was minted for, and colliding tools resolve in
//        their own category (W4, S2)
// Asked: 2026-12-28 · Source: Workflow Engine Stability BRIEF W4 + Opus plan review must-fix 5 · PR #4681
// Catches: browser/wait running agents/wait (bare cross-category lookup winning), a meta/* capability
//          reaching notify/* or vault/*, and browser/browser_wait refused even when correctly minted.

import '../../Support/TestHomeEnv';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/agent/services/WebSocketClientService', () => ({
  getWebSocketClientService: () => ({ connect: () => {}, onMessage: () => () => {}, send: async() => true }),
}));

import { BaseTool } from '@pkg/agent/tools/base';
import '@pkg/agent/tools/manifests';
import { ChatCompletionsServer } from '@pkg/main/chatCompletionsServer';

import { deriveCapabilitySigningKey, issueCapabilityToken } from '../../../../../../packages/runtime-protocol/src/capabilityToken.js';

const INSTALLATION_TOKEN = 'installation-token-for-capability-route-spec';

interface RouteReply { status: number; body: { success?: boolean; error?: string; resolvedTool?: string; requestedTool?: string } }

describe('internal tool route · workflow capabilities', () => {
  let server: ChatCompletionsServer;
  let listener: any;
  let base = '';
  const ran: string[] = [];

  beforeAll(async() => {
    vi.spyOn(BaseTool.prototype, 'call').mockImplementation(async function(this: BaseTool) {
      ran.push(`${ (this as any).metadata?.category }/${ this.name }`);
      return { toolName: this.name, success: true, result: 'ran' } as any;
    });
    server = new ChatCompletionsServer();
    (server as any).apiToken = INSTALLATION_TOKEN;
    listener = (server as any).app.listen(0, '127.0.0.1');
    await new Promise(resolve => listener.once('listening', resolve));
    base = `http://127.0.0.1:${ (listener.address() as AddressInfo).port }`;
  });

  afterAll(async() => {
    await new Promise(resolve => listener.close(resolve));
    vi.restoreAllMocks();
  });

  beforeEach(() => { ran.length = 0 });

  const capability = (scope: string) => issueCapabilityToken(
    { sub: 'workflow-run-spec', scopes: [scope], expiresInSeconds: 300 },
    deriveCapabilitySigningKey(INSTALLATION_TOKEN),
  );

  // Loopback only: plain node:http to the in-process server (the spec network guard wraps fetch).
  const call = (path: string, bearer: string) => new Promise<RouteReply>((resolve, reject) => {
    const req = request(`${ base }/v1/tools/internal/${ path }/call`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ bearer }` },
    }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text || '{}') }));
    });
    req.on('error', reject);
    req.end('{}');
  });

  it('refuses a meta/vault_read_secrets capability with 403 and names the real tool', async() => {
    // risk: permissions — a meta/* scope must never open vault/*.
    const reply = await call('meta/vault_read_secrets', capability('meta/vault_read_secrets'));

    expect(reply.status).toBe(403);
    expect(reply.body.error).toBe('Bearer capability does not match the requested tool');
    expect(reply.body.resolvedTool).toBe('vault/vault_read_secrets');
    expect(ran).toEqual([]);
  });

  it('never runs notify_user for a meta/notify_user capability', async() => {
    // risk: permissions — a meta/* scope must never open notify/*. In this spec the notify tool module does not
    // load (lookup answers 404); in the app the lookup finds notify/notify_user and the capability check answers 403.
    const reply = await call('meta/notify_user', capability('meta/notify_user'));

    expect([403, 404]).toContain(reply.status);
    if (reply.status === 403) expect(reply.body.resolvedTool).toBe('notify/notify_user');
    expect(ran).toEqual([]);
  });

  it('accepts a browser/browser_wait capability on /internal/browser/browser_wait and runs the browser tool', async() => {
    // risk: availability — colliding registry keys work once minted for their own category.
    const reply = await call('browser/browser_wait', capability('browser/browser_wait'));

    expect(reply.body.error ?? '').not.toContain('Bearer capability does not match');
    expect(reply.status).not.toBe(403);
    expect(ran).toEqual(['browser/wait']);
  });

  it('runs the browser wait tool for browser/wait, not agents/wait', async() => {
    // risk: permissions / data accuracy — category-first lookup (must-fix 5).
    const reply = await call('browser/wait', capability('browser/wait'));

    expect(reply.status).not.toBe(403);
    expect(ran).toEqual(['browser/wait']);
  });

  it('refuses an agents/wait capability on browser/wait', async() => {
    // risk: permissions — no cross-category reuse of a same-named tool.
    const reply = await call('browser/wait', capability('agents/wait'));

    // The auth middleware already rejects a capability whose scope differs from the URL target (401),
    // before the route's own category check (403) is reached.
    expect(reply.status).toBe(401);
    expect(ran).toEqual([]);
  });
});

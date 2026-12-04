// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it } from 'vitest';

import { agentRow, decision, PLUGIN_ID, PluginBridgeHarness, THREAD_A, THREAD_B } from './PluginBridgeHarness';

import type { AgentRow, DecisionsList, FileItem } from '@pkg/shared/plugins/PluginBridgeProtocol';

let harness: PluginBridgeHarness;
afterEach(() => harness?.cleanup());

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done });
  return { promise, resolve };
}

async function setup(declared = ['chat.agents.read', 'chat.decisions.read', 'chat.files.read', 'chat.navigate', 'storage'] as any[], granted?: any[]) {
  harness = new PluginBridgeHarness();
  await harness.install(declared, granted);
  harness.bindView('view-a', THREAD_A);
  return harness;
}

describe('PluginBridgeController permissions', () => {
  // risk: permissions — deny by default
  it('refuses a method whose permission the plugin was not granted', async() => {
    const h = await setup(['chat.agents.read']);
    h.decisions = [decision('d1', THREAD_A)];
    expect(await h.code('view-a', 'chat.decisions.list')).toBe('permission_denied');
    expect(await h.code('view-a', 'chat.files.list')).toBe('permission_denied');
    expect(await h.code('view-a', 'storage.get', { key: 'k' })).toBe('permission_denied');
    expect(await h.code('view-a', 'chat.agents.list')).toBe('ok');
  });

  // risk: permissions — consent belongs to one permission set; a grant for another set counts for nothing
  it('grants nothing when the stored consent does not match the active version permission hash', async() => {
    const h = await setup(['chat.agents.read', 'chat.decisions.read'], ['chat.agents.read', 'chat.decisions.read']);
    const record = (await h.store.get(PLUGIN_ID))!;
    const state = JSON.parse(require('node:fs').readFileSync(`${ h.root }/state.json`, 'utf8'));
    state.plugins[PLUGIN_ID].grants = { ...record.grants, permHash: 'sha256:other-version' };
    require('node:fs').writeFileSync(`${ h.root }/state.json`, JSON.stringify(state));
    await h.permissions.refresh(PLUGIN_ID);
    expect(await h.code('view-a', 'chat.agents.list')).toBe('permission_denied');
  });

  // risk: permissions — disabled plugins are refused immediately
  it('refuses every request once the plugin is disabled and closes its views', async() => {
    const h = await setup();
    expect(await h.code('view-a', 'host.info')).toBe('ok');
    await h.lifecycle.setEnabled(PLUGIN_ID, false);
    expect(await h.code('view-a', 'host.info')).toBe('permission_denied');
    expect(await h.code('view-a', 'chat.agents.list')).toBe('permission_denied');
    expect(h.registry.closed).toEqual([{ pluginId: PLUGIN_ID, status: 'disabled' }]);
    expect(h.notified).toContain('changed');
  });

  // risk: irreversible side effects — plugins can never answer, approve, dismiss, send or delete
  it('has no write path into chat state', async() => {
    const h = await setup(['chat.decisions.read', 'chat.agents.read']);
    for (const method of ['decisions.resolve', 'decisions.dismiss', 'chat.decisions.resolve', 'chat.decisions.answer', 'approval:resolve', 'chat.send', 'agents.stop', 'chat.files.delete']) {
      expect(await h.code('view-a', method, { id: 'd1', decision: 'approved' })).toBe('unknown_method');
    }
  });
});

describe('PluginBridgeController chat data', () => {
  // risk: tenant isolation — the thread comes from the binding, never from params
  it('ignores a forged threadId param and returns only the bound chat agents', async() => {
    const h = await setup();
    h.rows = [
      agentRow('job-a:0', THREAD_A, { state: 'blocked', stateReason: 'needs a key', lastCheckinSummary: 'writing tests', lastCheckinAt: '2026-12-01T10:04:00.000Z' }),
      agentRow('job-a2:0', THREAD_A, { parentJobId: 'job-a', parentTaskIndex: 0, state: 'lost' }),
      agentRow('job-b:0', THREAD_B, { label: 'Secret other chat agent' }),
    ];
    const agents = await h.call('view-a', 'chat.agents.list', { threadId: THREAD_B, rootThreadId: THREAD_B }) as AgentRow[];
    expect(agents.map(agent => agent.id)).toEqual(['job-a:0', 'job-a2:0']);
    expect(agents[0]).toEqual({ id: 'job-a:0', label: 'Agent job-a:0', agent: 'opus-worker', status: 'blocked', blockers: ['needs a key'], lastCheckin: { summary: 'writing tests', at: '2026-12-01T10:04:00.000Z' } });
    expect(agents[1].status).toBe('failed');
    expect(JSON.stringify(agents)).not.toContain(THREAD_A);
    expect(JSON.stringify(agents)).not.toContain('Secret');
  });

  // risk: data accuracy — decision status and open count
  it('maps decisions to read-only items with the right status and open count', async() => {
    const h = await setup();
    h.decisions = [
      decision('open-1', THREAD_A),
      decision('open-2', 'child-thread', { relatedConversationIds: ['child-thread', THREAD_A], kind: 'approval', status: 'deferred' }),
      decision('answered', THREAD_A, { status: 'answered', answers: [{ question: 'q', selected: ['secret answer'] }] }),
      decision('late', THREAD_A, { status: 'pending', attention: 'answered' }),
      decision('approved', THREAD_A, { kind: 'approval', status: 'approved', payload: { token: 'x' } as any }),
      decision('expired', THREAD_A, { status: 'expired' }),
      decision('dismissed', THREAD_A, { attention: 'dismissed' }),
      decision('elsewhere', THREAD_B),
    ];
    const list = await h.call('view-a', 'chat.decisions.list', { threadId: THREAD_B }) as DecisionsList;
    expect(list.open).toBe(2);
    expect(Object.fromEntries(list.items.map(item => [item.id, `${ item.kind }/${ item.status }`]))).toEqual({
      'open-1': 'question/open', 'open-2': 'approval/open', answered: 'question/answered', late: 'question/answered',
      approved: 'approval/answered', expired: 'question/expired', dismissed: 'question/dismissed',
    });
    expect(list.items[0]).toEqual({ id: 'open-1', title: 'Decision open-1', kind: 'question', status: 'open', createdAt: '2026-12-01T10:00:00.000Z' });
    expect(JSON.stringify(list)).not.toMatch(/secret answer|token|conversationId/);
  });

  // risk: data accuracy — files expose names, never paths; runIds come from the bound chat's projection
  it('lists files by basename using the bound chat runIds', async() => {
    const h = await setup();
    h.projection.put({ threadId: THREAD_A, artifacts: [], results: [], runIds: ['run-a'] });
    h.projection.put({ threadId: THREAD_B, artifacts: [], results: [], runIds: ['run-b'] });
    h.files = [{ id: 'f1', path: '/Users/me/Sulla/agent/run-a/report.pdf', mime: 'application/pdf', size: 12, updated_at: '2026-12-01T10:00:00.000Z' }];
    const files = await h.call('view-a', 'chat.files.list', { threadId: THREAD_B }) as FileItem[];
    expect(h.fileQueries).toEqual([{ threadId: THREAD_A, runIds: ['run-a'] }]);
    expect(files).toEqual([{ id: 'f1', name: 'report.pdf', kind: 'application/pdf', size: 12, updatedAt: '2026-12-01T10:00:00.000Z' }]);
  });

  // risk: privacy — bridge prose must not disclose credential-looking strings or absolute paths.
  it('redacts secrets and local paths in check-ins, blockers, decisions, results, files, and artifacts', async() => {
    const h = await setup(['chat.agents.read', 'chat.results.read', 'chat.decisions.read', 'chat.files.read', 'chat.artifacts.read']);
    const githubToken = `ghp_${ 'a'.repeat(36) }`;
    const githubOauthToken = `gho_${ 'g'.repeat(36) }`;
    const slackToken = `xoxb-${ 'h'.repeat(36) }`;
    const openAiKey = `sk-proj-${ 'b'.repeat(36) }`;
    const awsKey = `AKIA${ 'C'.repeat(16) }`;
    const jwt = `eyJ${ 'd'.repeat(20) }.eyJ${ 'e'.repeat(20) }.${ 'f'.repeat(20) }`;
    const longHex = 'a'.repeat(64);
    const longBase64 = `${ 'Q'.repeat(48) }==`;
    const posixPath = '/Users/agent/Library/Application Support/token.json';
    const linuxPath = '/home/worker/.cache/private.json';
    const workspacePath = '/workspace/project/.secrets/private.json';
    const windowsPath = 'C:\\Users\\worker\\AppData\\token.json';
    h.rows = [agentRow('job-a:0', THREAD_A, {
      state: 'blocked',
      label: `Agent ${ posixPath } ${ githubOauthToken }`,
      stateReason: `Blocked by ${ githubToken } at ${ linuxPath }`,
      lastCheckinSummary: `Authorization: Bearer ${ 'm'.repeat(40) } ${ windowsPath }`,
      lastCheckinAt: '2026-12-01T10:04:00.000Z',
    })];
    h.decisions = [decision('d1', THREAD_A, { title: `Approval ${ awsKey } ${ slackToken }` })];
    h.projection.put({
      threadId: THREAD_A,
      artifacts: [{ id: 'a1', title: `Artifact ${ longHex }`, kind: 'markdown' }],
      results: [{ id: 'job-a:0', title: `Result ${ openAiKey }`, summary: `JWT ${ jwt }; ${ longBase64 }; ${ linuxPath }; ${ workspacePath }`, status: 'done', at: '2026-12-01T10:04:00.000Z' }],
      runIds: ['run-a'],
    });
    h.files = [{ id: 'f1', name: `Report ${ jwt }`, path: posixPath, mime: `application/pdf ${ longBase64 }` }];

    const payload = JSON.stringify({
      agents: await h.call('view-a', 'chat.agents.list'),
      decisions: await h.call('view-a', 'chat.decisions.list'),
      results: await h.call('view-a', 'chat.results.list'),
      files: await h.call('view-a', 'chat.files.list'),
      artifacts: await h.call('view-a', 'chat.artifacts.list'),
    });
    for (const secret of [githubToken, githubOauthToken, slackToken, openAiKey, awsKey, jwt, longHex, longBase64, posixPath, linuxPath, workspacePath, 'C:\\Users\\worker']) {
      expect(payload).not.toContain(secret);
    }
    expect(payload.match(/\[redacted\]/g)?.length).toBeGreaterThanOrEqual(10);
  });
});

describe('PluginBridgeController navigation', () => {
  // risk: tenant isolation — cannot jump into another chat
  it('answers not_found for an id from another thread and sends nothing to the host', async() => {
    const h = await setup();
    h.decisions = [decision('mine', THREAD_A), decision('theirs', THREAD_B)];
    expect(await h.code('view-a', 'navigate.toDecision', { decisionId: 'theirs' })).toBe('not_found');
    expect(h.host.sent).toEqual([]);
    expect(await h.code('view-a', 'navigate.toDecision', { decisionId: 'mine' })).toBe('ok');
    expect(h.host.sent).toEqual([{ channel: 'plugin-host:navigate', payload: { threadId: THREAD_A, kind: 'decision', id: 'mine' } }]);
  });

  it('rejects a missing id as invalid_params', async() => {
    const h = await setup();
    expect(await h.code('view-a', 'navigate.toMessage', {})).toBe('invalid_params');
  });
});

describe('PluginBridgeController permission races', () => {
  // risk: permissions — an in-flight read must not answer after revoke, even if Undo re-grants it.
  it('denies a request whose permission generation changed while its data read was pending', async() => {
    const h = await setup();
    const pending = deferred<AgentRow[]>();
    h.data.agents = () => pending.promise;
    const request = h.call('view-a', 'chat.agents.list');

    await h.lifecycle.revoke(PLUGIN_ID, 'chat.agents.read');
    await h.lifecycle.restore(PLUGIN_ID, 'chat.agents.read');
    pending.resolve([{ id: 'job-a:0', label: 'Agent job-a:0', agent: 'agent', status: 'running' }]);

    await expect(request).rejects.toMatchObject({ code: 'permission_denied' });
  });

  // risk: permissions — revoke/restore during ownership lookup must not send a stale navigation.
  it('does not navigate after its permission generation changed during ownership lookup', async() => {
    const h = await setup();
    let resolveOwnership!: (owned: boolean) => void;
    h.data.owns = () => new Promise<boolean>(resolve => { resolveOwnership = resolve });
    const request = h.call('view-a', 'navigate.toDecision', { decisionId: 'd1' });

    await h.lifecycle.revoke(PLUGIN_ID, 'chat.navigate');
    await h.lifecycle.restore(PLUGIN_ID, 'chat.navigate');
    resolveOwnership(true);

    await expect(request).rejects.toMatchObject({ code: 'permission_denied' });
    expect(h.host.sent).toEqual([]);
  });

  // risk: permissions — an async push must not leak stale data after revoke/restore.
  it('suppresses a pending push across revoke and restore even after the guest resubscribes', async() => {
    const h = await setup();
    expect(h.registry.subscribe('view-a', 'chat.agents')).toBe('ok');
    const pending = deferred<AgentRow[]>();
    h.data.agents = () => pending.promise;
    h.agentsChanged();
    const flushing = h.events.flush();

    await h.lifecycle.revoke(PLUGIN_ID, 'chat.agents.read');
    await h.lifecycle.restore(PLUGIN_ID, 'chat.agents.read');
    expect(h.registry.subscribe('view-a', 'chat.agents')).toBe('ok');
    pending.resolve([{ id: 'job-a:0', label: 'Agent job-a:0', agent: 'agent', status: 'running' }]);
    await flushing;

    expect(h.registry.events.filter(event => event.topic === 'chat.agents')).toEqual([]);
  });
});

describe('PluginBridgeController storage', () => {
  // risk: data accuracy + limits — the 1 MB cap holds and a refused write changes nothing
  it('enforces the per-plugin 1 MB cap', async() => {
    const h = await setup();
    await h.call('view-a', 'storage.set', { key: 'small', value: { n: 1 } });
    expect(await h.code('view-a', 'storage.set', { key: 'big', value: 'x'.repeat(1024 * 1024) })).toBe('invalid_params');
    expect(await h.call('view-a', 'storage.get', { key: 'big' })).toBeNull();
    expect(await h.call('view-a', 'storage.get', { key: 'small' })).toEqual({ n: 1 });
    await h.call('view-a', 'storage.set', { key: 'almost', value: 'y'.repeat(1024 * 1024 - 64) });
    expect(await h.call('view-a', 'storage.get', { key: 'almost' })).toHaveLength(1024 * 1024 - 64);
  });

  // risk: availability — deeply nested bridge values are rejected before recursive serialization.
  it('rejects over-depth values without changing stored data', async() => {
    const h = await setup();
    await h.call('view-a', 'storage.set', { key: 'stable', value: 'kept' });
    let deep: unknown = 'leaf';
    for (let depth = 0; depth < 70; depth++) deep = { next: deep };
    expect(await h.code('view-a', 'storage.set', { key: 'deep', value: deep as any })).toBe('invalid_params');
    expect(await h.call('view-a', 'storage.get', { key: 'deep' })).toBeNull();
    expect(await h.call('view-a', 'storage.get', { key: 'stable' })).toBe('kept');
  });
});

describe('PluginBridgeController non-chat views (Amendment 3)', () => {
  // risk: tenant isolation — a settings/sidebar view has no chat
  it('answers unavailable for chat and navigate methods on a view bound to no chat; host, theme and storage work', async() => {
    const h = await setup();
    h.rows = [agentRow('job-a:0', THREAD_A)];
    h.bindView('settings', '', 'settings_page');
    expect(await h.code('settings', 'chat.agents.list')).toBe('unavailable');
    expect(await h.code('settings', 'chat.decisions.list')).toBe('unavailable');
    expect(await h.code('settings', 'navigate.toDecision', { decisionId: 'x' })).toBe('unavailable');
    expect(await h.call('settings', 'host.info')).toMatchObject({ pluginId: PLUGIN_ID, slot: 'settings_page', version: '1.0.0' });
    expect(await h.call('settings', 'theme.tokens')).toMatchObject({ mode: 'light' });
    await h.call('settings', 'storage.set', { key: 'k', value: 1 });
    expect(await h.call('settings', 'storage.get', { key: 'k' })).toBe(1);
    expect(h.bridge.isTopicGranted({ pluginId: PLUGIN_ID, viewId: 'settings', slot: 'settings_page', threadId: '' }, 'chat.agents')).toBe(false);
  });
});

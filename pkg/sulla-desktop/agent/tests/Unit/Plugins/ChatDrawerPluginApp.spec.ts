// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// The Chat Drawer plugin (plugins/chat-drawer) driven end to end through the real SDK client and
// wire transport, with a fake host on the other end of the wire. The fake host answers like main
// does under protocol v1 + amendment 1: explicit subscriptions, bridge.revoked, error codes.
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SullaPluginClient } from '../../../../../../packages/plugin-sdk/src/client/SullaPluginClient';
import { BridgeTransport, type PluginWireChannel } from '../../../../../../packages/plugin-sdk/src/transport/BridgeTransport';
import type { PluginBridgeRequest } from '../../../../../../packages/plugin-sdk/src/protocol/v1';
import { DrawerApp } from '../../../../../../plugins/chat-drawer/package/js/DrawerApp.js';
import { TimeText } from '../../../../../../plugins/chat-drawer/package/js/TimeText.js';

const repoRoot = path.resolve(__dirname, '../../../../../..');
const NOW = Date.parse('2026-12-01T12:00:00Z');

/** Everything the drawer may ever ask the host for. Anything else is a policy failure. */
const READ_AND_JUMP_METHODS = new Set([
  'bridge.subscribe', 'bridge.unsubscribe', 'host.info', 'theme.tokens',
  'chat.agents.list', 'chat.results.list', 'chat.decisions.list', 'chat.files.list', 'chat.artifacts.list',
  'navigate.toMessage', 'navigate.toDecision', 'navigate.toArtifact', 'navigate.toFile',
]);

type HostError = { code: string; message: string };

/** The main-process end of the wire for one plugin view. */
class FakeChatHost implements PluginWireChannel {
  readonly requests: PluginBridgeRequest[] = [];
  readonly subscribed = new Set<string>();
  readonly failures = new Map<string, HostError>();
  private readonly handlers = new Map<string, Set<(payload: unknown) => void>>();

  constructor(public data: Record<string, unknown>) {}

  send(channel: string, payload: unknown): void {
    expect(channel).toBe('plugin-bridge:request');
    const frame = payload as PluginBridgeRequest;
    this.requests.push(frame);
    queueMicrotask(() => this.answer(frame));
  }

  listen(channel: string, handler: (payload: unknown) => void): () => void {
    const set = this.handlers.get(channel) ?? new Set();
    set.add(handler);
    this.handlers.set(channel, set);
    return () => set.delete(handler);
  }

  /** Pushes a topic event the way main does: only to views subscribed to it. */
  push(topic: string, data: unknown): void {
    if (topic !== 'bridge.revoked' && !this.subscribed.has(topic)) return;
    this.emit('plugin-bridge:event', { topic, data });
  }

  /** The user revoked the permission behind `topic` in Settings › Plugins. */
  revoke(topic: string, method: string): void {
    this.subscribed.delete(topic);
    this.failures.set(method, { code: 'permission_denied', message: 'revoked' });
    this.push('bridge.revoked', { topic });
  }

  methods(): string[] {
    return this.requests.map(frame => frame.method);
  }

  calls(method: string): PluginBridgeRequest[] {
    return this.requests.filter(frame => frame.method === method);
  }

  private answer(frame: PluginBridgeRequest): void {
    const failure = this.failures.get(frame.method);
    if (failure) return this.respond(frame.id, { ok: false, error: failure });
    if (frame.method === 'bridge.subscribe') this.subscribed.add(String(frame.params?.topic));
    if (frame.method === 'bridge.unsubscribe') this.subscribed.delete(String(frame.params?.topic));
    if (frame.method.startsWith('bridge.') || frame.method.startsWith('navigate.')) return this.respond(frame.id, { ok: true, result: null });
    if (frame.method in this.data) return this.respond(frame.id, { ok: true, result: this.data[frame.method] });
    this.respond(frame.id, { ok: false, error: { code: 'unknown_method', message: frame.method } });
  }

  private respond(id: string, body: object): void {
    this.emit('plugin-bridge:response', { id, ...body });
  }

  private emit(channel: string, payload: unknown): void {
    for (const handler of [...this.handlers.get(channel) ?? []]) handler(payload);
  }
}

const decisions = {
  open:  2,
  items: [
    { id: 'd-1', title: 'Deploy to staging?', kind: 'approval', status: 'open', createdAt: '2026-12-01T11:50:00Z', messageId: 'm-9' },
    { id: 'd-2', title: 'Which region?', kind: 'question', status: 'open', createdAt: '2026-12-01T11:40:00Z' },
    { id: 'd-3', title: 'Use Postgres?', kind: 'question', status: 'answered', createdAt: '2026-12-01T10:00:00Z' },
  ],
};

function chatData(): Record<string, unknown> {
  return {
    'theme.tokens':        { mode: 'light', tokens: { '--accent': '#0969da' } },
    'chat.agents.list':    [{ id: 'a-1', label: 'Build the API', agent: 'sonnet-worker', status: 'running', lastCheckin: { summary: 'Writing routes', at: '2026-12-01T11:58:00Z' }, messageId: 'm-1' }],
    'chat.results.list':   [{ id: 'r-1', title: 'PR opened', summary: 'Draft PR with tests', at: '2026-12-01T11:30:00Z', messageId: 'm-2' }],
    'chat.decisions.list': structuredClone(decisions),
    'chat.files.list':     [{ id: 'f-1', name: 'plan.md', kind: 'markdown', size: 2048, updatedAt: '2026-12-01T11:00:00Z' }],
    'chat.artifacts.list': [],
  };
}

const flush = async() => {
  for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0));
};

class DrawerHarness {
  readonly host: FakeChatHost;
  readonly app: any;

  constructor(data = chatData()) {
    const html = fs.readFileSync(path.join(repoRoot, 'plugins/chat-drawer/package/panel.html'), 'utf8');
    document.body.innerHTML = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>')).replace(/<script[^>]*><\/script>/g, '');
    document.documentElement.removeAttribute('data-theme');
    this.host = new FakeChatHost(data);
    const client = new SullaPluginClient(new BridgeTransport(this.host), { timeoutMs: 0, onListenerError: () => {} });
    this.app = new DrawerApp(client, document, new TimeText(() => NOW));
  }

  async start(): Promise<this> {
    this.app.start();
    await flush();
    return this;
  }

  tab(id: string): HTMLButtonElement | null {
    return document.querySelector(`#cd-tabs [data-tab="${ id }"]`);
  }

  badge(id: string): string | null {
    return this.tab(id)?.querySelector('.sdk-badge')?.textContent ?? null;
  }

  panel(): HTMLElement {
    return document.getElementById('cd-panel')!;
  }

  async open(id: string): Promise<void> {
    this.tab(id)!.click();
    await flush();
  }
}

let harness: DrawerHarness;
beforeEach(() => { harness = new DrawerHarness() });
afterEach(() => { harness.app.dispose() });

describe('Chat Drawer plugin · For You (read-only decisions)', () => {
  it('shows the open-decision count and offers only "Open card", which calls navigate.toDecision', async() => {
    // risk: policy — a plugin must never be able to answer, approve, deny or dismiss
    await harness.start();
    expect(harness.badge('for-you')).toBe('2');
    expect(harness.tab('for-you')!.classList.contains('sdk-attention')).toBe(true);

    await harness.open('for-you');
    expect(harness.panel().querySelector('.wy-n')!.textContent).toBe('2');
    const buttons = [...harness.panel().querySelectorAll('button')];
    expect(buttons.map(button => button.textContent)).toEqual(['Open card', 'Open card', 'Open card']);
    expect(harness.panel().querySelectorAll('input, textarea, select, form')).toHaveLength(0);

    (harness.panel().querySelector('[data-decision-id="d-2"] button') as HTMLButtonElement).click();
    await flush();
    expect(harness.host.calls('navigate.toDecision').map(frame => frame.params)).toEqual([{ decisionId: 'd-2' }]);

    // Nothing but reads, subscriptions and jumps ever went over the wire.
    for (const method of harness.host.methods()) expect(READ_AND_JUMP_METHODS.has(method), method).toBe(true);
    expect(harness.host.methods().some(method => /answer|approve|deny|dismiss|resolve|send|post|delete|stop|storage/.test(method))).toBe(false);
  });

  it('never shows fewer open requests than it lists, and zero open means no badge', async() => {
    // risk: data accuracy — the count is what tells the user something waits on them
    harness = new DrawerHarness({ ...chatData(), 'chat.decisions.list': { open: 0, items: decisions.items } });
    await harness.start();
    expect(harness.badge('for-you')).toBe('2');

    harness.host.push('chat.decisions', { open: 0, items: [decisions.items[2]] });
    await flush();
    expect(harness.badge('for-you')).toBeNull();
    expect(harness.tab('for-you')!.classList.contains('sdk-attention')).toBe(false);
  });

  it('reports a refused jump instead of failing silently', async() => {
    // risk: policy — chat.navigate can be revoked independently of reads
    await harness.start();
    harness.host.failures.set('navigate.toDecision', { code: 'permission_denied', message: 'no' });
    await harness.open('for-you');
    (harness.panel().querySelector('[data-decision-id="d-1"] button') as HTMLButtonElement).click();
    await flush();
    const notice = document.getElementById('cd-notice')!;
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toContain('Settings › Plugins');
  });
});

describe('Chat Drawer plugin · live updates', () => {
  it('re-renders the open tab and the counts when the host pushes a topic event', async() => {
    // risk: data accuracy — the drawer must track the chat without a reload
    await harness.start();
    expect(harness.panel().textContent).toContain('Build the API');

    harness.host.push('chat.agents', [
      { id: 'a-1', label: 'Build the API', agent: 'sonnet-worker', status: 'done' },
      { id: 'a-2', label: 'Review the diff', agent: 'opus-worker', status: 'blocked', blockers: ['Needs a staging token'] },
    ]);
    harness.host.push('chat.decisions', { open: 3, items: [] });
    await flush();

    expect(harness.panel().querySelector('[data-agent-id="a-2"]')!.textContent).toContain('Needs a staging token');
    expect(harness.panel().querySelector('.ln-sum')!.textContent).toContain('1 blocked');
    expect(harness.tab('sulla')!.querySelector('.sdk-pulse')).toBeNull();
    expect(harness.badge('for-you')).toBe('3');
    expect(harness.panel().querySelector('.ln-for-you')!.textContent).toContain('3 requests in For You');
  });

  it('reloads every list when the active chat changes', async() => {
    // risk: tenant/chat isolation — never keep showing the previous chat's data
    await harness.start();
    const before = harness.host.calls('chat.results.list').length;
    harness.host.data['chat.results.list'] = [{ id: 'r-9', title: 'Other chat result', at: '2026-12-01T11:59:00Z' }];
    harness.host.push('host.thread', { changed: true });
    await flush();

    for (const method of ['chat.agents.list', 'chat.results.list', 'chat.decisions.list', 'chat.files.list', 'chat.artifacts.list']) {
      expect(harness.host.calls(method).length, method).toBe(before + 1);
    }
    await harness.open('results');
    expect(harness.panel().textContent).toContain('Other chat result');
    expect(harness.panel().textContent).not.toContain('PR opened');
  });

  it('jumps to a result message through navigate.toMessage', async() => {
    // risk: business logic — jump-to-message targets the right card
    await harness.start();
    await harness.open('results');
    (harness.panel().querySelector('[data-result-id="r-1"] button') as HTMLButtonElement).click();
    await flush();
    expect(harness.host.calls('navigate.toMessage').map(frame => frame.params)).toEqual([{ messageId: 'm-2' }]);
  });

  it('renders chat text as text, never as markup', async() => {
    // risk: security — chat data is untrusted inside the plugin page
    harness = new DrawerHarness({ ...chatData(), 'chat.results.list': [{ id: 'r-x', title: '<img src=x onerror="window.pwned=1">', at: '2026-12-01T11:00:00Z' }] });
    await harness.start();
    await harness.open('results');
    expect(harness.panel().querySelector('img')).toBeNull();
    expect(harness.panel().textContent).toContain('<img src=x onerror="window.pwned=1">');
  });
});

describe('Chat Drawer plugin · permissions and availability', () => {
  it('shows "Permission removed" for a revoked tab and stops updating it', async() => {
    // risk: permissions — revocation must take effect in the UI immediately
    await harness.start();
    await harness.open('results');
    expect(harness.panel().textContent).toContain('PR opened');

    harness.host.revoke('chat.results', 'chat.results.list');
    await flush();
    expect(harness.panel().querySelector('[data-state="revoked"]')!.textContent).toContain('Permission removed');
    expect(harness.panel().textContent).not.toContain('PR opened');
    expect(harness.tab('results')!.dataset.state).toBe('revoked');

    // A chat switch re-asks; the refusal still reads as removed, and other tabs keep working.
    harness.host.push('host.thread', { changed: true });
    await flush();
    expect(harness.panel().textContent).toContain('Permission removed');
    await harness.open('files');
    expect(harness.panel().textContent).toContain('plan.md');
  });

  it('explains a permission that was never granted', async() => {
    // risk: permissions — a denied read shows no data and says why
    harness.host.failures.set('chat.files.list', { code: 'permission_denied', message: 'no' });
    await harness.start();
    await harness.open('files');
    expect(harness.panel().querySelector('[data-state="denied"]')!.textContent).toContain('Permission not granted');
  });

  it('shows "Not available" when the host cannot serve, and recovers on Retry', async() => {
    // risk: business logic — unavailable (no chat bound) must not look like an empty chat
    harness.host.failures.set('chat.files.list', { code: 'unavailable', message: 'no chat' });
    await harness.start();
    await harness.open('files');
    expect(harness.panel().querySelector('[data-state="unavailable"]')!.textContent).toContain('Not available right now');

    harness.host.failures.delete('chat.files.list');
    (harness.panel().querySelector('button') as HTMLButtonElement).click();
    await flush();
    expect(harness.panel().textContent).toContain('plan.md');
  });
});

describe('Chat Drawer plugin · Artifacts tab', () => {
  it('is hidden while the chat has no artifacts, appears with a count, and hides again', async() => {
    // risk: business logic — Artifacts shows only when present (matches the built-in drawer)
    await harness.start();
    expect(harness.tab('artifacts')).toBeNull();
    expect(harness.tab('files')).not.toBeNull();

    harness.host.push('chat.artifacts', [{ id: 'art-1', title: 'Sales chart', kind: 'html' }]);
    await flush();
    expect(harness.badge('artifacts')).toBe('1');
    await harness.open('artifacts');
    (harness.panel().querySelector('[data-artifact-id="art-1"] button') as HTMLButtonElement).click();
    await flush();
    expect(harness.host.calls('navigate.toArtifact').map(frame => frame.params)).toEqual([{ artifactId: 'art-1' }]);

    harness.host.push('chat.artifacts', []);
    await flush();
    expect(harness.tab('artifacts')).toBeNull();
    expect(harness.panel().dataset.tab).toBe('sulla');
  });
});

describe('Chat Drawer plugin · theme', () => {
  it('starts light, follows the host into dark and back', async() => {
    // risk: business logic — the drawer must match the host's light/dark mode
    harness.host.data['theme.tokens'] = { mode: 'dark', tokens: { '--accent': '#4493f8', 'bg-surface': '#161b22' } };
    await harness.start();
    const root = document.documentElement;
    expect(root.dataset.theme).toBe('dark');
    expect(root.style.getPropertyValue('--bg-surface')).toBe('#161b22');

    harness.host.push('theme', { mode: 'light', tokens: { '--accent': '#0969da' } });
    await flush();
    expect(root.dataset.theme).toBe('light');
    expect(root.style.getPropertyValue('--accent')).toBe('#0969da');
  });
});

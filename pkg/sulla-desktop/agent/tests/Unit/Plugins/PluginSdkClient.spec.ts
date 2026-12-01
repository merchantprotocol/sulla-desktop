// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SullaPluginClient } from '../../../../../../packages/plugin-sdk/src/client/SullaPluginClient';
import { SullaPluginError } from '../../../../../../packages/plugin-sdk/src/client/SullaPluginError';
import { BridgeTransport, type PluginWireChannel } from '../../../../../../packages/plugin-sdk/src/transport/BridgeTransport';
import type { PluginBridgeRequest } from '../../../../../../packages/plugin-sdk/src/protocol/v1';

/** The main-process end of the wire: records every guest frame and lets the test answer or push. */
class InMemoryHostWire implements PluginWireChannel {
  readonly sent: PluginBridgeRequest[] = [];
  private readonly handlers = new Map<string, Set<(payload: unknown) => void>>();
  autoAck = true;

  send(channel: string, payload: unknown): void {
    expect(channel).toBe('plugin-bridge:request');
    const frame = payload as PluginBridgeRequest;
    this.sent.push(frame);
    if (this.autoAck && frame.method.startsWith('bridge.')) queueMicrotask(() => this.respond(frame.id, { ok: true, result: null }));
  }

  listen(channel: string, handler: (payload: unknown) => void): () => void {
    const set = this.handlers.get(channel) ?? new Set();
    set.add(handler);
    this.handlers.set(channel, set);
    return () => set.delete(handler);
  }

  respond(id: string, body: { ok: true; result: unknown } | { ok: false; error: unknown }): void {
    for (const handler of this.handlers.get('plugin-bridge:response') ?? []) handler({ id, ...body });
  }

  push(topic: string, data: unknown): void {
    for (const handler of this.handlers.get('plugin-bridge:event') ?? []) handler({ topic, data });
  }

  frames(method: string): PluginBridgeRequest[] {
    return this.sent.filter(frame => frame.method === method);
  }

  last(method: string): PluginBridgeRequest {
    const frames = this.frames(method);
    return frames[frames.length - 1];
  }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function setup(options: { onSubscribeError?: (topic: string, error: SullaPluginError) => void } = {}) {
  const wire = new InMemoryHostWire();
  const transport = new BridgeTransport(wire, { onSubscribeError: options.onSubscribeError });
  const client = new SullaPluginClient(transport, { timeoutMs: 0, onListenerError: () => {} });
  return { wire, transport, client };
}

afterEach(() => { vi.useRealTimers() });

describe('SDK request/response correlation', () => {
  // risk: data accuracy, a plugin must never receive another call's answer
  it('settles concurrent calls with their own responses when the host answers out of order', async() => {
    const { wire, transport, client } = setup();
    const agents = client.chat.agents.list();
    const decisions = client.chat.decisions.list();
    const info = client.host.info();
    await flush();
    const [agentsFrame, decisionsFrame, infoFrame] = wire.sent;
    expect(new Set(wire.sent.map(frame => frame.id)).size).toBe(3);
    expect(agentsFrame.method).toBe('chat.agents.list');

    wire.respond(infoFrame.id, { ok: true, result: { protocol: 1, pluginId: 'com.example.x' } });
    wire.respond(agentsFrame.id, { ok: true, result: [{ id: 'a1', label: 'Builder', agent: 'sonnet', status: 'running' }] });
    wire.respond(decisionsFrame.id, { ok: true, result: { open: 2, items: [] } });

    await expect(info).resolves.toEqual({ protocol: 1, pluginId: 'com.example.x' });
    await expect(agents).resolves.toEqual([{ id: 'a1', label: 'Builder', agent: 'sonnet', status: 'running' }]);
    await expect(decisions).resolves.toEqual({ open: 2, items: [] });
    expect(transport.pendingCount()).toBe(0);
  });

  it('ignores a duplicate or unknown response id instead of settling a different call', async() => {
    const { wire, transport, client } = setup();
    const first = client.host.info();
    await flush();
    const firstId = wire.sent[0].id;
    wire.respond(firstId, { ok: true, result: 'one' });
    await expect(first).resolves.toBe('one');

    const second = client.host.info();
    await flush();
    wire.respond(firstId, { ok: true, result: 'stale' });
    wire.respond('never-sent', { ok: true, result: 'forged' });
    expect(transport.pendingCount()).toBe(1);
    wire.respond(wire.sent[1].id, { ok: true, result: 'two' });
    await expect(second).resolves.toBe('two');
  });

  it('sends the exact method and params the protocol defines', async() => {
    const { wire, client } = setup();
    void client.navigate.toMessage('msg_42');
    void client.storage.set('k', { a: 1 });
    await flush();
    expect(wire.sent.map(({ method, params }) => ({ method, params }))).toEqual([
      { method: 'navigate.toMessage', params: { messageId: 'msg_42' } },
      { method: 'storage.set', params: { key: 'k', value: { a: 1 } } },
    ]);
  });

  // risk: input validation, a bad id must not reach the host
  it('rejects an empty navigation id locally with invalid_params and sends nothing', async() => {
    const { wire, client } = setup();
    await expect(client.navigate.toDecision('')).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(client.storage.get('')).rejects.toMatchObject({ code: 'invalid_params' });
    expect(wire.sent).toHaveLength(0);
  });

  it('rejects every waiting call with unavailable when the bridge closes', async() => {
    const { transport, client } = setup();
    const pending = client.chat.files.list();
    await flush();
    transport.close();
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' });
    await expect(client.host.info()).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('SDK error mapping', () => {
  // risk: permissions, plugins branch on these codes (e.g. show "not granted")
  it.each(['permission_denied', 'invalid_params', 'not_found', 'rate_limited', 'unavailable', 'unknown_method'])('keeps the host code %s', async code => {
    const { wire, client } = setup();
    const call = client.chat.results.list();
    await flush();
    wire.respond(wire.sent[0].id, { ok: false, error: { code, message: `host said ${ code }` } });
    const error = await call.catch(e => e);
    expect(error).toBeInstanceOf(SullaPluginError);
    expect(error).toMatchObject({ code, message: `host said ${ code }`, method: 'chat.results.list' });
  });

  it('maps a code outside protocol v1 to unavailable', async() => {
    const { wire, client } = setup();
    const call = client.chat.results.list();
    await flush();
    wire.respond(wire.sent[0].id, { ok: false, error: { code: 'EACCES', message: 'raw internals' } });
    await expect(call).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('recovers the code from an Error that crossed contextBridge (custom fields dropped)', async() => {
    const bridge = {
      request: async() => { throw new Error('Error invoking remote method \'plugin-bridge:request\': Error: permission_denied: chat.decisions.read not granted') },
      subscribe: () => () => {},
    };
    const client = new SullaPluginClient(bridge, { timeoutMs: 0 });
    await expect(client.chat.decisions.list()).rejects.toMatchObject({ code: 'permission_denied', message: 'chat.decisions.read not granted' });
  });

  it('times out a call the host never answers with unavailable', async() => {
    vi.useFakeTimers();
    const client = new SullaPluginClient({ request: () => new Promise(() => {}), subscribe: () => () => {} }, { timeoutMs: 1000 });
    const call = client.host.info().catch(error => error);
    await vi.advanceTimersByTimeAsync(1001);
    expect(await call).toMatchObject({ code: 'unavailable', method: 'host.info' });
  });

  it('refuses to build a client when window.sullaPlugin is missing', () => {
    expect(() => SullaPluginClient.fromWindow({})).toThrow(SullaPluginError);
  });
});

describe('SDK subscribe/unsubscribe', () => {
  // risk: permissions + resource use, main pushes only subscribed topics (contract amendment 1)
  it('sends bridge.subscribe once for the first listener and bridge.unsubscribe once when the last leaves', async() => {
    const { wire, client } = setup();
    const a: unknown[] = [];
    const b: unknown[] = [];
    const offA = client.chat.agents.subscribe(rows => a.push(rows));
    const offB = client.chat.agents.subscribe(rows => b.push(rows));
    await flush();
    expect(wire.frames('bridge.subscribe').map(frame => frame.params)).toEqual([{ topic: 'chat.agents' }]);

    wire.push('chat.agents', [{ id: 'a1' }]);
    expect(a).toEqual([[{ id: 'a1' }]]);
    expect(b).toEqual([[{ id: 'a1' }]]);

    offA();
    offA();
    await flush();
    expect(wire.frames('bridge.unsubscribe')).toHaveLength(0);
    wire.push('chat.agents', [{ id: 'a2' }]);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(2);

    offB();
    await flush();
    expect(wire.frames('bridge.unsubscribe').map(frame => frame.params)).toEqual([{ topic: 'chat.agents' }]);
    wire.push('chat.agents', [{ id: 'a3' }]);
    expect(b).toHaveLength(2);
    expect(client.listenerCount('chat.agents')).toBe(0);
  });

  // risk: resource use, the guest preload may get many window.sullaPlugin.subscribe calls for one topic
  it('transport: many guest listeners on one topic share one wire subscription', async() => {
    const { wire, transport } = setup();
    const seen: string[] = [];
    const offA = transport.subscribe('chat.results', () => seen.push('a'));
    const offB = transport.subscribe('chat.results', () => seen.push('b'));
    await flush();
    expect(wire.frames('bridge.subscribe')).toHaveLength(1);
    offA();
    await flush();
    expect(wire.frames('bridge.unsubscribe')).toHaveLength(0);
    wire.push('chat.results', []);
    expect(seen).toEqual(['b']);
    offB();
    await flush();
    expect(wire.frames('bridge.unsubscribe').map(frame => frame.params)).toEqual([{ topic: 'chat.results' }]);
  });

  it('only delivers events for the subscribed topic', async() => {
    const { wire, client } = setup();
    const seen: unknown[] = [];
    client.chat.files.subscribe(files => seen.push(files));
    wire.push('chat.decisions', { open: 1, items: [] });
    wire.push('chat.files', [{ id: 'f1', name: 'a.md', kind: 'md' }]);
    expect(seen).toEqual([[{ id: 'f1', name: 'a.md', kind: 'md' }]]);
  });

  it('keeps delivering to other listeners when one throws', async() => {
    const { wire, client } = setup();
    const seen: unknown[] = [];
    client.subscribe('theme', () => { throw new Error('plugin bug') });
    client.subscribe('theme', theme => seen.push(theme));
    wire.push('theme', { mode: 'dark', tokens: {} });
    expect(seen).toEqual([{ mode: 'dark', tokens: {} }]);
  });

  // risk: permissions, a denied subscription must not linger as if it were live
  it('drops the listeners and reports permission_denied when the host refuses a subscription', async() => {
    const errors: Array<[string, string]> = [];
    const { wire, transport, client } = setup({ onSubscribeError: (topic, error) => errors.push([topic, error.code]) });
    wire.autoAck = false;
    client.chat.decisions.subscribe(() => {});
    await flush();
    wire.respond(wire.last('bridge.subscribe').id, { ok: false, error: { code: 'permission_denied', message: 'not granted' } });
    await flush();
    expect(errors).toEqual([['chat.decisions', 'permission_denied']]);
    expect(transport.listenerCount('chat.decisions')).toBe(0);
  });

  // risk: permissions, revoke applies immediately
  it('closes a revoked topic, tells the plugin, and sends no unsubscribe for it', async() => {
    const { wire, client } = setup();
    const agents: unknown[] = [];
    const revoked: unknown[] = [];
    const off = client.chat.agents.subscribe(rows => agents.push(rows));
    client.onRevoked(event => revoked.push(event));
    await flush();

    wire.push('bridge.revoked', { topic: 'chat.agents' });
    wire.push('chat.agents', [{ id: 'late' }]);
    off();
    await flush();

    expect(revoked).toEqual([{ topic: 'chat.agents' }]);
    expect(agents).toEqual([]);
    expect(client.listenerCount('chat.agents')).toBe(0);
    expect(wire.frames('bridge.unsubscribe')).toHaveLength(0);
  });

  it('rejects an unknown topic locally', () => {
    const { client } = setup();
    expect(() => client.subscribe('chat.messages' as never, () => {})).toThrow(expect.objectContaining({ code: 'invalid_params' }));
  });

  it('watch() shows the snapshot, then live updates', async() => {
    const { wire, client } = setup();
    const seen: unknown[] = [];
    client.chat.agents.watch(rows => seen.push(rows));
    await flush();
    wire.respond(wire.last('chat.agents.list').id, { ok: true, result: [{ id: 'snap' }] });
    await flush();
    wire.push('chat.agents', [{ id: 'live' }]);
    expect(seen).toEqual([[{ id: 'snap' }], [{ id: 'live' }]]);
  });

  // risk: data accuracy, an older snapshot must not overwrite a newer pushed state
  it('watch() drops a snapshot that arrives after a newer live update', async() => {
    const { wire, client } = setup();
    const seen: unknown[] = [];
    client.chat.agents.watch(rows => seen.push(rows));
    await flush();
    wire.push('chat.agents', [{ id: 'newer' }]);
    wire.respond(wire.last('chat.agents.list').id, { ok: true, result: [{ id: 'older' }] });
    await flush();
    expect(seen).toEqual([[{ id: 'newer' }]]);
  });

  it('watch() stops listening and reports when the snapshot is denied', async() => {
    const { wire, client } = setup();
    const errors: string[] = [];
    client.chat.decisions.watch(() => {}, error => errors.push(error.code));
    await flush();
    wire.respond(wire.last('chat.decisions.list').id, { ok: false, error: { code: 'permission_denied', message: 'no' } });
    await flush();
    expect(errors).toEqual(['permission_denied']);
    expect(client.listenerCount('chat.decisions')).toBe(0);
  });

  it('dispose() closes every subscription on the wire', async() => {
    const { wire, client } = setup();
    client.chat.agents.subscribe(() => {});
    client.theme.watch(() => {});
    await flush();
    client.dispose();
    await flush();
    expect(wire.frames('bridge.unsubscribe').map(frame => (frame.params as { topic: string }).topic).sort()).toEqual(['chat.agents', 'theme']);
  });
});

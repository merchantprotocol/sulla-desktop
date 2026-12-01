// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it } from 'vitest';

import { agentRow, decision, PLUGIN_ID, PluginBridgeHarness, THREAD_A, THREAD_B } from './PluginBridgeHarness';

let harness: PluginBridgeHarness;
afterEach(() => harness?.cleanup());

async function setup() {
  harness = new PluginBridgeHarness();
  await harness.install(['chat.agents.read', 'chat.decisions.read']);
  harness.bindView('view-a', THREAD_A);
  harness.bindView('view-b', THREAD_B);
  return harness;
}

describe('PluginEventHub live pushes', () => {
  // risk: tenant isolation — pushes go only to subscribed views of the changed chat
  it('pushes agent changes only to subscribed views, each with its own chat data', async() => {
    const h = await setup();
    expect(h.registry.subscribe('view-a', 'chat.agents')).toBe('ok');
    h.rows = [agentRow('job-a:0', THREAD_A), agentRow('job-b:0', THREAD_B)];
    h.agentsChanged();
    await h.tick();
    expect(h.registry.events).toEqual([{ viewId: 'view-a', topic: 'chat.agents', data: [expect.objectContaining({ id: 'job-a:0' })] }]);

    h.agentsChanged();
    await h.tick();
    expect(h.registry.events).toHaveLength(1); // unchanged data is not re-sent
  });

  // risk: permissions — revoke applies to open subscriptions immediately
  it('drops subscriptions and tells the guest on revoke; later changes are not pushed', async() => {
    const h = await setup();
    h.registry.subscribe('view-a', 'chat.decisions');
    h.registry.subscribe('view-a', 'chat.agents');
    h.decisions = [decision('d1', THREAD_A)];
    h.decisionChanged(h.decisions[0]);
    await h.tick();
    expect(h.registry.events.map(event => event.topic)).toEqual(['chat.decisions']);

    await h.lifecycle.revoke(PLUGIN_ID, 'chat.decisions.read');
    expect(h.registry.events.at(-1)).toEqual({ viewId: 'view-a', topic: 'bridge.revoked', data: { topic: 'chat.decisions' } });
    expect(h.registry.subscriptions('view-a')).toEqual(['chat.agents']);
    expect(await h.code('view-a', 'chat.decisions.list')).toBe('permission_denied');

    h.decisions = [decision('d1', THREAD_A), decision('d2', THREAD_A)];
    h.decisionChanged(h.decisions[1]);
    await h.tick();
    expect(h.registry.events.filter(event => event.topic === 'chat.decisions')).toHaveLength(1);
    // A re-subscribe attempt is refused while revoked.
    expect(h.registry.subscribe('view-a', 'chat.decisions')).toBe('permission_denied');
    // The revoke is persisted for the active version.
    expect((await h.store.grants(PLUGIN_ID))?.permissions).not.toContain('chat.decisions.read');
  });

  // risk: data accuracy — a re-bound view is told its chat changed and gets the new chat's data
  it('announces host.thread and refreshes data when a view is re-bound to another chat', async() => {
    const h = await setup();
    h.registry.subscribe('view-a', 'host.thread');
    h.registry.subscribe('view-a', 'chat.agents');
    h.rows = [agentRow('job-a:0', THREAD_A), agentRow('job-b:0', THREAD_B)];
    const view = h.registry.bind({ viewId: 'view-a', pluginId: PLUGIN_ID, slot: 'chat_side_panel', threadId: THREAD_B });
    h.events.threadChanged(view);
    expect(h.registry.events[0]).toEqual({ viewId: 'view-a', topic: 'host.thread', data: { changed: true } });
    await h.tick();
    expect(h.registry.events[1]).toEqual({ viewId: 'view-a', topic: 'chat.agents', data: [expect.objectContaining({ id: 'job-b:0' })] });
  });
});

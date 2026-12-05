/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { describe, expect, it } from 'vitest';

import { PluginViewSession, type PluginViewIpc } from '@pkg/components/plugins/PluginViewSession';
import { PluginPanelState } from '@pkg/pages/chat/plugins/PluginPanelState';
import type { PluginViewStatusEvent } from '@pkg/shared/plugins/PluginHostIpc';

type StatusListener = (event: unknown, payload: PluginViewStatusEvent) => void;
class FakeIpc {
  calls: { channel: string; payload: any }[] = [];
  refuseBind = false;
  listener: StatusListener | null = null;
  async invoke(channel: string, payload: any) {
    this.calls.push({ channel, payload });
    if (channel === 'plugins:bind-view' && this.refuseBind) throw new Error('refused');
  }
  on(_channel: string, listener: StatusListener) { this.listener = listener }
  removeListener() { this.listener = null }
  status(payload: PluginViewStatusEvent) { this.listener?.({}, payload) }
}

function setup() {
  const ipc = new FakeIpc();
  let n = 0;
  let disabled = 0;
  const session = new PluginViewSession(ipc as unknown as PluginViewIpc, () => ({ pluginId: 'com.a.plugin', slot: 'chat_side_panel', threadId: 'thread-A' }), () => `view-${ ++n }`, () => { disabled++ });
  session.start();
  return { ipc, session, disabledCount: () => disabled };
}

describe('PluginViewSession', () => {
  // risk: policy — main binds exactly this view to this plugin, slot, thread and guest.
  it('binds once with the guest webContentsId and unbinds on stop', async() => {
    const { ipc, session } = setup();
    expect(await session.bind(0)).toBe(false);
    expect(await session.bind(42)).toBe(true);
    expect(await session.bind(42)).toBe(false);
    expect(session.state.value).toBe('ok');
    session.stop();
    expect(ipc.calls).toEqual([
      { channel: 'plugins:bind-view', payload: { viewId: 'view-1', pluginId: 'com.a.plugin', slot: 'chat_side_panel', threadId: 'thread-A', webContentsId: 42 } },
      { channel: 'plugins:unbind-view', payload: { viewId: 'view-1' } },
    ]);
  });

  // risk: policy — a refused binding never shows the guest as working.
  it('shows the view as failed when main refuses the binding', async() => {
    const { ipc, session } = setup();
    ipc.refuseBind = true;
    expect(await session.bind(7)).toBe(false);
    expect(session.state.value).toBe('crashed');
  });

  // risk: business logic — only this view's status events change it; disabled removes it.
  it('follows status events for its own view id only, and reload gets a new view id', async() => {
    const { ipc, session, disabledCount } = setup();
    await session.bind(42);
    ipc.status({ viewId: 'view-other', pluginId: 'com.a.plugin', status: 'crashed' });
    ipc.status({ viewId: 'view-1', pluginId: 'com.other', status: 'crashed' });
    expect(session.state.value).toBe('ok');
    ipc.status({ viewId: 'view-1', pluginId: 'com.a.plugin', status: 'unresponsive' });
    expect(session.state.value).toBe('unresponsive');
    ipc.status({ viewId: 'view-1', pluginId: 'com.a.plugin', status: 'flooded' });
    expect(session.state.value).toBe('crashed');

    session.reload();
    expect(session.viewId).toBe('view-2');
    expect(session.state.value).toBe('loading');
    expect(ipc.calls.at(-1)).toEqual({ channel: 'plugins:unbind-view', payload: { viewId: 'view-1' } });
    await session.bind(43);
    ipc.status({ viewId: 'view-2', pluginId: 'com.a.plugin', status: 'disabled' });
    expect(session.state.value).toBe('disabled');
    expect(disabledCount()).toBe(1);
    expect(ipc.calls.at(-1)).toEqual({ channel: 'plugins:unbind-view', payload: { viewId: 'view-2' } });
    expect(await session.bind(44)).toBe(false);
  });

  // risk: availability — an uncaught plugin error reaches the host's recoverable error state.
  it('maps an errored main-process status to the recoverable error state', async() => {
    const { ipc, session } = setup();
    await session.bind(42);

    ipc.status({ viewId: 'view-1', pluginId: 'com.a.plugin', status: 'errored' } as unknown as PluginViewStatusEvent);

    expect(session.state.value).toBe('errored');
    session.reload();
    expect(session.state.value).toBe('loading');
  });
});

describe('PluginPanelState', () => {
  // risk: business logic — one plugin panel at a time; a disabled plugin's panel closes.
  it('keeps at most one plugin panel open and closes it when its plugin is no longer active', () => {
    const state = new PluginPanelState();
    state.toggle('com.a', 360);
    expect(state.openPluginId.value).toBe('com.a');
    expect(state.layout.preferredWidth.value).toBe(360);
    state.toggle('com.b');
    expect(state.openPluginId.value).toBe('com.b');
    expect(state.isOpen('com.a')).toBe(false);
    state.closeUnless(id => id === 'com.b');
    expect(state.openPluginId.value).toBe('com.b');
    state.closeUnless(() => false);
    expect(state.openPluginId.value).toBeNull();
    state.toggle('com.a');
    state.toggle('com.a');
    expect(state.openPluginId.value).toBeNull();
    state.dispose();
  });

  // risk: business logic — narrow windows overlay instead of squeezing the chat.
  it('docks when there is room and overlays when the window is narrow', () => {
    const state = new PluginPanelState();
    state.toggle('com.a', 360);
    state.layout.fitAvailableWidth(1400);
    expect(state.docked.value).toBe(true);
    expect(state.layout.width.value).toBe(360);
    state.layout.fitAvailableWidth(600);
    expect(state.layout.mode.value).toBe('overlay');
    expect(state.docked.value).toBe(false);
    state.dispose();
  });
});

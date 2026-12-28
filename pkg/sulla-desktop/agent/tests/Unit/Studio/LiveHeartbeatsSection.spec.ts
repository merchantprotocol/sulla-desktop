// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

import { ChatHeartbeatAdminService } from '@pkg/agent/services/ChatHeartbeatAdminService';
import { ChatHeartbeatAuthority } from '@pkg/agent/services/ChatHeartbeatAuthority';
import { LiveHeartbeatPresenter } from '@pkg/components/studio/live/LiveHeartbeatPresenter';
import { LiveHeartbeatsController, type LiveHeartbeatsIpc } from '@pkg/components/studio/live/LiveHeartbeatsController';
import LiveHeartbeatsSection from '@pkg/components/studio/live/LiveHeartbeatsSection.vue';
import { HeartbeatAdminIpcController } from '@pkg/main/heartbeatAdminIpc';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';

/** Main-process IPC handlers wired straight to a renderer-side ipc fake (no Electron). */
function bridge(admin: ChatHeartbeatAdminService) {
  const handlers = new Map<string, (event: unknown, input?: any) => unknown>();
  const listeners = new Map<string, Set<() => void>>();
  const broadcasts: string[] = [];
  new HeartbeatAdminIpcController({ handle: (channel: string, handler: any) => { handlers.set(channel, handler) } } as any,
    () => admin, channel => { broadcasts.push(channel); for (const listener of listeners.get(channel) ?? []) listener() }).register();
  const ipc: LiveHeartbeatsIpc = {
    invoke: (async(channel: string, input?: unknown) => handlers.get(channel)!({}, input)) as any,
    on: (channel, listener) => { listeners.set(channel, (listeners.get(channel) ?? new Set()).add(listener)) },
    removeListener: (channel, listener) => { listeners.get(channel)?.delete(listener) },
  };
  return { ipc, broadcasts };
}

describe('Live Agents heartbeat section', () => {
  // Story: Jonathon can see every running heartbeat in Live Agents and turn one off with one click
  // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
  // Catches: a running heartbeat missing from Live Agents, or Turn off leaving it running
  it('shows each running heartbeat with its contract and turns it off from the row button', async() => {
    const now = Date.now();
    const authority = new ChatHeartbeatAuthority(new MemoryChatHeartbeatStore(), {
      now: Date.now, setTimer: (() => 0) as any, clearTimer: () => undefined,
      isBusy: () => false, deliver: async() => true, legacy: async() => [],
      pendingWait: async() => false, setActive: () => undefined,
    });
    await authority.configure('job-thread', { intervalMinutes: 5, setBy: 'agent', contract: { done: 'Docs site deployed', maxMinutes: 60 } },
      async() => ({ channel: 'sulla-desktop', label: 'Docs worker' }));
    await authority.configure('chat-1', { intervalMinutes: 10, setBy: 'human' }, async() => ({ channel: 'sulla-desktop' }));
    const admin = new ChatHeartbeatAdminService(authority, { labelFor: async threadId => threadId === 'chat-1' ? 'Release chat' : null });
    const { ipc, broadcasts } = bridge(admin);
    const controller = new LiveHeartbeatsController(ipc);
    controller.start();

    const wrapper = mount(LiveHeartbeatsSection, {
      props: { controller, presenter: new LiveHeartbeatPresenter(), now, search: '', selectable: () => undefined },
    });
    await flushPromises();

    const rows = () => wrapper.findAll('.hb-row');
    expect(rows()).toHaveLength(2);
    const docs = rows().find(row => row.text().includes('Docs worker'))!;
    expect(docs.text()).toContain('Docs site deployed');
    expect(rows().some(row => row.text().includes('Release chat'))).toBe(true);

    await docs.find('button.danger').trigger('click');
    await flushPromises();

    expect(await authority.read('job-thread')).toMatchObject({ enabled: false, stopReason: 'turned_off_live_agents' });
    expect(await authority.read('chat-1')).toMatchObject({ enabled: true });
    expect(broadcasts).toContain('heartbeats-admin:changed');
    expect(rows()).toHaveLength(1);
    expect(rows()[0].text()).toContain('Release chat');
    controller.dispose();
    wrapper.unmount();
  });

  // Story: Jonathon can see every running heartbeat in Live Agents and turn one off with one click
  // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
  // Catches: a failed turn-off that silently hides the row while the heartbeat keeps running
  it('keeps the row and shows the error when turn-off fails', async() => {
    const view = {
      threadId: 't', label: 'Worker', setBy: 'agent' as const, contract: { done: 'x', maxMinutes: 60 },
      intervalMinutes: 5, startedAt: Date.now(), expiresAt: Date.now() + 3_600_000, nextAt: null,
    };
    const invoke = vi.fn(async(channel: string) => channel === 'heartbeats-admin:list'
      ? { success: true, heartbeats: [view] }
      : { success: false, error: 'storage offline' });
    const controller = new LiveHeartbeatsController({ invoke, on: () => undefined, removeListener: () => undefined } as any);
    controller.start();
    const wrapper = mount(LiveHeartbeatsSection, {
      props: { controller, presenter: new LiveHeartbeatPresenter(), now: Date.now(), search: '', selectable: () => undefined },
    });
    await flushPromises();
    await wrapper.find('.hb-row button.danger').trigger('click');
    await flushPromises();
    expect(invoke).toHaveBeenCalledWith('heartbeats-admin:turn-off', { threadId: 't' });
    expect(wrapper.findAll('.hb-row')).toHaveLength(1);
    expect(wrapper.find('.hb-row').text()).toContain('storage offline');
    wrapper.unmount();
  });

  // Story: Jonathon can see every running heartbeat in Live Agents and turn one off with one click
  // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
  // Catches: a heartbeat change that lands mid-load and never shows until the next unrelated refresh
  it('reads the list again when a change arrives while a read is in flight', async() => {
    const row = (threadId: string) => ({
      threadId, label: threadId, setBy: 'agent' as const, contract: { done: 'x', maxMinutes: 60 },
      intervalMinutes: 5, startedAt: 1, expiresAt: 2, nextAt: null,
    });
    const reads: Array<(value: unknown) => void> = [];
    const invoke = vi.fn(() => new Promise(resolve => { reads.push(resolve) }));
    let changed: (() => void) | undefined;
    const controller = new LiveHeartbeatsController({
      invoke, on: (_channel: string, listener: () => void) => { changed = listener }, removeListener: () => undefined,
    } as any);
    controller.start();
    expect(invoke).toHaveBeenCalledTimes(1);
    changed!(); // a heartbeat turned on while the first read is still running
    reads[0]({ success: true, heartbeats: [] });
    await flushPromises();
    expect(invoke).toHaveBeenCalledTimes(2);
    reads[1]({ success: true, heartbeats: [row('new-one')] });
    await flushPromises();
    expect(controller.heartbeats.value.map(view => view.threadId)).toEqual(['new-one']);
    expect(invoke).toHaveBeenCalledTimes(2);
    controller.dispose();
  });
});

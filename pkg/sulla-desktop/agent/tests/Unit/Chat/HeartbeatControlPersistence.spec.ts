// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom


import { EventEmitter } from 'node:events';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatHeartbeatDeliver } from '@pkg/agent/services/ChatHeartbeatScheduler';
import { ChatHeartbeatAuthority } from '@pkg/agent/services/ChatHeartbeatAuthority';
import { ChatHeartbeatIpcController } from '@pkg/main/chatHeartbeatIpc';
import type { IpcListener } from '@pkg/main/ipc/IpcController';
import HeartbeatControl from '@pkg/pages/chat/components/composer/HeartbeatControl.vue';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';

const renderer = vi.hoisted(() => ({ invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: renderer }));

class Sender extends EventEmitter {
  destroyed = false;
  isDestroyed() { return this.destroyed }
  send = vi.fn((name: string, value: unknown) => this.emit(name, {}, value));
}

class Fixture {
  readonly store = new MemoryChatHeartbeatStore();
  readonly a = new Sender();
  readonly sibling = new Sender();
  readonly other = new Sender();
  readonly deliver = vi.fn<ChatHeartbeatDeliver>(async() => true);
  readonly authority = new ChatHeartbeatAuthority(this.store, {
    now: Date.now, isBusy: () => false, deliver: this.deliver,
    legacy: async() => [], setActive: () => undefined, pendingWait: async() => false,
  });
  readonly handlers = new Map<string, IpcListener>();

  constructor() {
    new ChatHeartbeatIpcController({ handle: (name, handler) => { this.handlers.set(name, handler) } },
      () => this.authority, async() => ({ channel: 'sulla-desktop' })).register();
    renderer.invoke.mockImplementation((name, input) => this.invoke(this.a, name, input));
    renderer.on.mockImplementation((name, callback) => { this.a.on(name, callback) });
    renderer.removeListener.mockImplementation((name, callback) => { this.a.removeListener(name, callback) });
  }

  async invoke(sender: Sender, name: string, input: unknown) {
    return this.handlers.get(name)!({ sender }, input);
  }

  register(sender: Sender, threadId: string) {
    return this.invoke(sender, 'chat-heartbeat:register', { threadId, viewId: 'test' });
  }

  write(threadId = 'thread-a') {
    return this.authority.configure(threadId, { intervalMinutes: 1, setBy: 'agent', contract: { done: 'Test work finished' } }, async() => ({ channel: 'sulla-desktop' }));
  }
}

describe('composer and Desktop IPC share heartbeat authority', () => {
  afterEach(() => vi.clearAllMocks());

  it('shows agent ON on a mounted composer without reload; human OFF reaches both windows only', async() => {
    // risk: tool writes are invisible in chat, or one window closes a sibling's schedule.
    const f = new Fixture();
    const controller = new ChatController();
    controller.setBackendThreadId('thread-a');
    const wrapper = mount(HeartbeatControl, { global: { provide: { [ChatControllerKey as symbol]: controller } } });
    try {
      await flushPromises();
      await f.register(f.sibling, 'thread-a');
      await f.register(f.other, 'thread-b');
      await wrapper.find('.heartbeat-heart').trigger('click');
      const control = wrapper.get('[role="switch"]');
      expect(control.attributes('aria-checked')).toBe('false');
      const start = performance.now();
      await f.write();
      await flushPromises();
      expect(performance.now() - start).toBeLessThan(2_000);
      expect(control.attributes('aria-checked')).toBe('true');
      expect(f.sibling.send).toHaveBeenLastCalledWith('chat-heartbeat:status', expect.objectContaining({ actor: 'agent' }));
      expect(f.other.send).not.toHaveBeenCalled();
      f.a.send('chat-heartbeat:beat', {
        threadId: 'thread-a', createdAt: 123, intervalMinutes: 1, message: 'Heartbeat notice',
      });
      expect(controller.messages.value).toContainEqual(expect.objectContaining({ kind: 'heartbeat', text: 'Heartbeat notice' }));
      await f.invoke(f.sibling, 'chat-heartbeat:unregister', { threadId: 'thread-a', viewId: 'test' });
      expect((await f.authority.read('thread-a')).enabled).toBe(true);
      await control.trigger('click');
      await flushPromises();
      expect(control.attributes('aria-checked')).toBe('false');
      expect(await f.authority.read('thread-a')).toMatchObject({ enabled: false, actor: 'human' });
      expect((await f.register(f.sibling, 'thread-a')).status).toMatchObject({ enabled: false, actor: 'human' });
    } finally {
      wrapper.unmount();
      await flushPromises();
      await f.authority.configure('thread-a', { intervalMinutes: null }, async() => ({ channel: 'sulla-desktop' }));
    }
  });

  it('accepts a startup broadcast ahead of bootstrap, ignores the late reply and rejects old-thread updates', async() => {
    // risk: a slow attach response rolls back a newer edit or paints the previous chat's heartbeat.
    const f = new Fixture();
    const controller = new ChatController();
    controller.setBackendThreadId('thread-a');
    let release!: () => void;
    let held = true;
    const unblock = new Promise<void>(resolve => { release = resolve });
    renderer.invoke.mockImplementation(async(name, input) => {
      const result = await f.invoke(f.a, name, input);
      if (name === 'chat-heartbeat:register' && held) {
        held = false;
        await unblock;
      }
      return result;
    });
    const wrapper = mount(HeartbeatControl, { global: { provide: { [ChatControllerKey as symbol]: controller } } });
    try {
      await flushPromises();
      const status = await f.write();
      await flushPromises();
      expect(controller.heartbeat.value).toMatchObject({ threadId: 'thread-a', enabled: true, revision: status.revision });
      release();
      await flushPromises();
      expect(controller.heartbeat.value).toMatchObject({ enabled: true });
      controller.setBackendThreadId('thread-b');
      f.a.send('chat-heartbeat:status', { ...status, revision: 99 });
      await flushPromises();
      expect(controller.heartbeat.value).toMatchObject({ threadId: 'thread-b', enabled: false });
      expect((await f.authority.read('thread-a')).enabled).toBe(true);
    } finally {
      release();
      wrapper.unmount();
      await flushPromises();
      await f.authority.configure('thread-a', { intervalMinutes: null }, async() => ({ channel: 'sulla-desktop' }));
    }
  });
});

// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ModeRail from './ModeRail.vue';

const bridge = vi.hoisted(() => ({
  count: 0,
  invoke: vi.fn(),
  listeners: new Map<string, (...args: any[]) => void>(),
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: {
  invoke: (...args: any[]) => bridge.invoke(...args),
  on: (channel: string, listener: (...args: any[]) => void) => bridge.listeners.set(channel, listener),
  removeListener: (channel: string) => bridge.listeners.delete(channel),
} }));
vi.mock('electron', () => ({ ipcRenderer: { send: vi.fn() } }));

let wrapper: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  bridge.count = 2;
  bridge.listeners.clear();
  bridge.invoke.mockReset().mockImplementation(async(channel: string) => channel === 'decisions:pending-count' ? bridge.count : undefined);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0; });
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  vi.unstubAllGlobals();
});

describe('ModeRail decision badge', () => {
  it('loads and refreshes a count-only badge without polling decisions:list', async() => {
    wrapper = mount(ModeRail, { props: { active: 'chat' } });
    await flushPromises();
    expect(wrapper.find('.decision-badge').text()).toBe('2');
    expect(bridge.invoke).toHaveBeenCalledWith('decisions:pending-count');
    expect(bridge.invoke).not.toHaveBeenCalledWith('decisions:list');

    bridge.count = 5;
    bridge.listeners.get('decisions:count-changed')?.();
    await flushPromises();
    expect(wrapper.find('.decision-badge').text()).toBe('5');
    expect(wrapper.find('.decision-badge').attributes('aria-label')).toBe('5 decisions waiting');
    expect(bridge.invoke).not.toHaveBeenCalledWith('decisions:list');
  });
});

// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ModeRail from './ModeRail.vue';
import { AgentRouterNativeContentPolicy } from '@pkg/pages/AgentRouterNativeContentPolicy';

const electron = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('electron', () => ({ ipcRenderer: electron }));
vi.mock('@pkg/composables/useDecisions', async() => {
  const { ref } = await import('vue');

  return { useDecisions: () => ({ pending: ref([]) }) };
});

function stubTooltipMeasurements(requestId: string): void {
  const style = {
    color: 'rgb(10, 20, 30)', backgroundColor: 'rgb(240, 240, 240)', borderTopColor: 'rgb(80, 80, 80)',
    borderTopLeftRadius: '5px', boxShadow: 'none', font: '11px monospace', fontSize: '11px', letterSpacing: '1px',
    padding: '5px 10px', paddingLeft: '10px', paddingRight: '10px', paddingTop: '5px', paddingBottom: '5px',
    borderLeftWidth: '1px', borderRightWidth: '1px', borderTopWidth: '1px', borderBottomWidth: '1px',
    transition: 'opacity .12s ease', transitionDelay: '0s',
  };

  vi.stubGlobal('crypto', { randomUUID: () => requestId });
  vi.spyOn(window, 'getComputedStyle').mockReturnValue(style as CSSStyleDeclaration);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ font: '11px monospace', measureText: () => ({ width: 38 }) } as any);
}

describe('ModeRail tooltip behavior', () => {
  afterEach(() => {
    electron.send.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses the native overlay for an active Browser WebContentsView and hides it on exit', async() => {
    // risk: interaction-routing — Browser WebContentsView content must not cover the active rail label.
    stubTooltipMeasurements('rail-request-1');
    const policy = new AgentRouterNativeContentPolicy(false);
    const nativeContentActive = policy.isActive('/Browser/browser', [{ id: 'browser', mode: 'browser' }], new Set(['browser']));
    const wrapper = mount(ModeRail, { props: { active: 'browser', nativeContentActive } });
    const browserButton = wrapper.findAll('button.mode-btn').find(button => button.attributes('aria-label') === 'Browser')!;

    await browserButton.trigger('pointerenter', { pointerType: 'mouse' });
    expect(electron.send).toHaveBeenCalledWith('mode-rail-tooltip:show', expect.objectContaining({ requestId: 'rail-request-1' }));
    await browserButton.trigger('pointerleave');
    expect(electron.send).toHaveBeenLastCalledWith('mode-rail-tooltip:hide', 'rail-request-1');
    wrapper.unmount();
  });

  it.each(['chat', 'files'])('keeps the %s renderer on the existing shell tooltip fallback', async(active) => {
    // risk: interaction-routing — shell-rendered pages must retain their CSS tooltip instead of a native overlay.
    const policy = new AgentRouterNativeContentPolicy(false);
    const nativeContentActive = policy.isActive(`/Browser/${ active }`, [{ id: active, mode: active }], new Set([active]));
    const wrapper = mount(ModeRail, { props: { active, nativeContentActive } });
    const modeButton = wrapper.findAll('button.mode-btn').find(button => button.attributes('aria-label') === active.charAt(0).toUpperCase() + active.slice(1))!;

    await modeButton.trigger('pointerenter', { pointerType: 'mouse' });

    expect(electron.send).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('keeps an unmounted Browser route on the shell tooltip fallback', async() => {
    // risk: lifecycle — a Browser mode label must not spawn a native window after its view is gone.
    const wrapper = mount(ModeRail, { props: { active: 'browser', nativeContentActive: false } });
    const browserButton = wrapper.findAll('button.mode-btn').find(button => button.attributes('aria-label') === 'Browser')!;

    await browserButton.trigger('pointerenter', { pointerType: 'mouse' });

    expect(electron.send).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it.each(['chat', 'files'])('uses the native overlay for a %s tab hosted in a native internal view', async(active) => {
    // risk: interaction-routing — native internal tab views also cover the shell renderer's pseudo-element.
    stubTooltipMeasurements(`native-${active}`);
    const policy = new AgentRouterNativeContentPolicy(true);
    const nativeContentActive = policy.isActive(`/Browser/native-${ active }`, [{ id: `native-${ active }`, mode: active }], new Set([`native-${ active }`]));
    const wrapper = mount(ModeRail, { props: { active, nativeContentActive } });
    const modeButton = wrapper.findAll('button.mode-btn').find(button => button.attributes('aria-label') === active.charAt(0).toUpperCase() + active.slice(1))!;

    await modeButton.trigger('pointerenter', { pointerType: 'mouse' });

    expect(electron.send).toHaveBeenCalledWith('mode-rail-tooltip:show', expect.objectContaining({ requestId: `native-${active}` }));
    wrapper.unmount();
  });

  it('keeps shell-only Chat and Files surfaces on the CSS fallback when per-tab views are disabled', () => {
    // risk: interaction-routing — embedded Chat/Files must not create an overlay that is above unrelated shell content.
    const policy = new AgentRouterNativeContentPolicy(false);

    for (const mode of ['chat', 'files']) {
      expect(policy.isActive(`/Browser/${ mode }`, [{ id: mode, mode }], new Set([mode]))).toBe(false);
    }
  });

  it('does not enable the native overlay without a mounted active content tab', () => {
    // risk: lifecycle — missing or unopened routes must leave the rail on its shell tooltip.
    const policy = new AgentRouterNativeContentPolicy(true);

    expect(policy.isActive('/Chat', [{ id: 'chat', mode: 'chat' }], new Set(['chat']))).toBe(false);
    expect(policy.isActive('/Browser/missing', [{ id: 'chat', mode: 'chat' }], new Set(['chat']))).toBe(false);
    expect(policy.isActive('/Browser/chat', [{ id: 'chat', mode: 'chat' }], new Set())).toBe(false);
  });

  it('dismisses a Browser label when its active tab changes', async() => {
    // risk: navigation — changing native tabs must not leave the previous hover label behind.
    stubTooltipMeasurements('rail-request-2');
    const wrapper = mount(ModeRail, { props: { active: 'browser', activeTabKey: '/Browser/first', nativeContentActive: true } });
    const browserButton = wrapper.findAll('button.mode-btn').find(button => button.attributes('aria-label') === 'Browser')!;

    await browserButton.trigger('pointerenter', { pointerType: 'mouse' });
    await wrapper.setProps({ activeTabKey: '/Browser/second' });

    expect(electron.send).toHaveBeenLastCalledWith('mode-rail-tooltip:hide', 'rail-request-2');
    wrapper.unmount();
  });
});

// SPDX-License-Identifier: GPL-2.0-or-later

import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ModeRail from './ModeRail.vue';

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

  it('uses the native overlay only for the Browser tab and hides it on exit', async() => {
    // risk: interaction-routing — Browser content must not cover the active rail label.
    stubTooltipMeasurements('rail-request-1');
    const wrapper = mount(ModeRail, { props: { active: 'browser' } });
    const browserButton = wrapper.findAll('button.mode-btn').find(button => button.attributes('aria-label') === 'Browser')!;

    await browserButton.trigger('pointerenter', { pointerType: 'mouse' });
    expect(electron.send).toHaveBeenCalledWith('mode-rail-tooltip:show', expect.objectContaining({ requestId: 'rail-request-1' }));
    await browserButton.trigger('pointerleave');
    expect(electron.send).toHaveBeenLastCalledWith('mode-rail-tooltip:hide', 'rail-request-1');
    wrapper.unmount();
  });

  it.each(['chat', 'files'])('keeps the %s renderer on the existing shell tooltip fallback', async(active) => {
    // risk: navigation — non-Browser modes must keep their existing renderer tooltip path.
    const wrapper = mount(ModeRail, { props: { active } });
    const chatButton = wrapper.findAll('button.mode-btn').find(button => button.attributes('aria-label') === 'Chat')!;

    await chatButton.trigger('pointerenter', { pointerType: 'mouse' });

    expect(electron.send).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('dismisses a Browser label when its active tab changes', async() => {
    // risk: navigation — changing native tabs must not leave the previous hover label behind.
    stubTooltipMeasurements('rail-request-2');
    const wrapper = mount(ModeRail, { props: { active: 'browser', activeTabKey: '/Browser/first' } });
    const browserButton = wrapper.findAll('button.mode-btn').find(button => button.attributes('aria-label') === 'Browser')!;

    await browserButton.trigger('pointerenter', { pointerType: 'mouse' });
    await wrapper.setProps({ activeTabKey: '/Browser/second' });

    expect(electron.send).toHaveBeenLastCalledWith('mode-rail-tooltip:hide', 'rail-request-2');
    wrapper.unmount();
  });
});

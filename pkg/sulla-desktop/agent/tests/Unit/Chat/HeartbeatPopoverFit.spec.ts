// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ invoke: vi.fn().mockResolvedValue({ success: true }), on: vi.fn(), removeListener: vi.fn() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: f }));

import HeartbeatControl from '@pkg/pages/chat/components/composer/HeartbeatControl.vue';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';

function rect(left: number, right: number): DOMRect {
  return { left, right, width: right - left, top: 0, bottom: 40, height: 40, x: left, y: 0, toJSON: () => ({}) } as DOMRect;
}

describe('HeartbeatControl popover fit', () => {
  afterEach(() => { document.body.innerHTML = '' });

  it('opening the popover never runs past either edge of the clipping chat pane', async() => {
    // risk: the 360px popover anchors to the heart's left edge again and is cut off by the right pane.
    // Pane geometries: wide pane, narrow pane beside a wide right panel, phone width, heart near the pane's left edge.
    const cases: { pane: [number, number]; heartRight: number }[] = [
      { pane: [0, 1200], heartRight: 1110 },
      { pane: [220, 620], heartRight: 530 },
      { pane: [0, 390], heartRight: 300 },
      { pane: [400, 700], heartRight: 480 },
    ];

    for (const { pane: [paneLeft, paneRight], heartRight } of cases) {
      const pane = document.createElement('div');

      pane.style.overflow = 'hidden';
      pane.getBoundingClientRect = () => rect(paneLeft, paneRight);
      document.body.appendChild(pane);
      const controller = new ChatController();
      const wrapper = mount(HeartbeatControl, { attachTo: pane, global: { provide: { [ChatControllerKey as symbol]: controller } } });

      try {
        (wrapper.element as HTMLElement).getBoundingClientRect = () => rect(heartRight - 44, heartRight);
        await wrapper.get('button.heartbeat-heart').trigger('click');
        await flushPromises();
        const width = parseFloat((wrapper.get('form.heartbeat-popover').element as HTMLElement).style.maxWidth);
        // The popover's right edge is the heart's right edge (CSS right: 0); its left edge is right minus width.
        const popoverLeft = heartRight - width;

        expect(width).toBeGreaterThan(0);
        expect(width).toBeLessThanOrEqual(360);
        expect(popoverLeft).toBeGreaterThanOrEqual(paneLeft);
        expect(heartRight).toBeLessThanOrEqual(paneRight);
      } finally {
        wrapper.unmount();
        pane.remove();
      }
    }
  });

  it('recomputes the max width when the open chat pane is narrowed', async() => {
    // risk: a live ChatPaneDivider resize leaves the popover at its old width and clips Message/Save.
    const observers: { observed: Set<Element>; trigger: (target: Element) => void; disconnected: () => boolean }[] = [];
    const originalResizeObserver = window.ResizeObserver;
    class TestResizeObserver {
      readonly observed = new Set<Element>();
      private isDisconnected = false;

      constructor(private readonly callback: ResizeObserverCallback) {
        observers.push({
          observed: this.observed,
          trigger: target => { if (this.observed.has(target)) this.callback([], this as unknown as ResizeObserver) },
          disconnected: () => this.isDisconnected,
        });
      }

      observe(target: Element): void { this.observed.add(target) }
      unobserve(target: Element): void { this.observed.delete(target) }
      disconnect(): void { this.isDisconnected = true; this.observed.clear() }
    }

    Object.defineProperty(window, 'ResizeObserver', { configurable: true, value: TestResizeObserver });
    const pane = document.createElement('div');
    let paneBounds = rect(0, 1200);
    let heartRight = 1110;

    pane.style.overflow = 'hidden';
    pane.getBoundingClientRect = () => paneBounds;
    document.body.appendChild(pane);
    const controller = new ChatController();
    const wrapper = mount(HeartbeatControl, { attachTo: pane, global: { provide: { [ChatControllerKey as symbol]: controller } } });
    let didUnmount = false;

    function unmount(): void {
      if (!didUnmount) {
        wrapper.unmount();
        didUnmount = true;
      }
    }

    try {
      const anchor = wrapper.element as HTMLElement;

      anchor.getBoundingClientRect = () => rect(heartRight - 44, heartRight);
      await wrapper.get('button.heartbeat-heart').trigger('click');
      await flushPromises();

      const popover = wrapper.get('form.heartbeat-popover').element as HTMLElement;

      expect(parseFloat(popover.style.maxWidth)).toBe(360);
      expect(observers[0].observed.has(anchor)).toBe(true);
      expect(observers[0].observed.has(pane)).toBe(true);

      paneBounds = rect(220, 620);
      heartRight = 530;
      observers.forEach(observer => observer.trigger(pane));
      await flushPromises();

      expect(parseFloat(popover.style.maxWidth)).toBe(294);

      paneBounds = rect(400, 700);
      heartRight = 480;
      window.dispatchEvent(new Event('resize'));
      await flushPromises();
      expect(parseFloat(popover.style.maxWidth)).toBe(64);

      await wrapper.get('button.heartbeat-heart').trigger('click');
      await flushPromises();
      expect(observers[0].disconnected()).toBe(true);

      await wrapper.get('button.heartbeat-heart').trigger('click');
      await flushPromises();
      expect(observers).toHaveLength(2);
      unmount();
      expect(observers[1].disconnected()).toBe(true);
    } finally {
      unmount();
      pane.remove();
      if (originalResizeObserver) Object.defineProperty(window, 'ResizeObserver', { configurable: true, value: originalResizeObserver });
      else Reflect.deleteProperty(window, 'ResizeObserver');
    }
  });
});

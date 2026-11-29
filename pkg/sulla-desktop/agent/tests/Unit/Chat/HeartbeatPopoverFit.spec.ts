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
});

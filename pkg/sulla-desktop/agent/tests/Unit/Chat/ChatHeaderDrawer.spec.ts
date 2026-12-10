// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import ChatHeader from '@pkg/pages/chat/components/chrome/ChatHeader.vue';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import { ChatDrawerState } from '@pkg/pages/chat/services/ChatDrawerState';

describe('chat drawer header control', () => {
  it('shows and opens the drawer when the legacy setting is absent or false', async() => {
    const controller = new ChatController();
    const drawer = new ChatDrawerState();
    const header = mount(ChatHeader, {
      props:  { onToggleDrawer: () => drawer.toggle() },
      global: { provide: { [ChatControllerKey as symbol]: controller } },
    });

    try {
      const toggle = header.find('.ch-drawer-toggle');

      expect(toggle.exists()).toBe(true);
      await toggle.trigger('click');
      expect(drawer.visible.value).toBe(true);
    } finally {
      header.unmount();
      controller.dispose();
    }
  });
});

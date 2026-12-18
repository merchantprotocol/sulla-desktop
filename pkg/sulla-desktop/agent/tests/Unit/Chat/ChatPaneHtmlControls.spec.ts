// @vitest-environment jsdom
/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

import ChatPaneFileBody from '../../../../pages/chat/components/artifact/pane/ChatPaneFileBody.vue';
import type { ChatPaneServices } from '../../../../pages/chat/services/pane/ChatPaneServices';

function fakeServices(): ChatPaneServices {
  return {
    fileLoader: {
      load: vi.fn(async() => ({
        view: {
          status: 'ready' as const,
          document: { fileId: 'file-1', name: 'mockup.html', path: 'Projects/demo/mockup.html', versionId: 'v1', updatedAt: '2026-12-18T00:00:00Z' },
          body: { kind: 'html' as const, source: '<!doctype html><html><body><h1>Mockup</h1></body></html>', assetBaseUrl: 'sulla-files-preview://tok/Projects/demo/mockup.html' },
        },
        release: vi.fn(),
      })),
      cancel: vi.fn(),
    },
    createFileWatcher: () => ({ watch: vi.fn(), stop: vi.fn() }),
  } as unknown as ChatPaneServices;
}

describe('ChatPaneFileBody HTML preview controls', () => {
  it('exposes Desktop, Phone, and Full screen controls for HTML files in the split pane', async() => {
    const wrapper = mount(ChatPaneFileBody, {
      props: { fileId: 'file-1', services: fakeServices() },
    });
    await flushPromises();

    const desktopButton = wrapper.get('[title="Desktop width"]');
    const phoneButton = wrapper.get('[title="Phone width"]');
    const fullscreenButton = wrapper.get('[title="Full screen"]');

    expect(desktopButton.attributes('aria-pressed')).toBe('true');
    expect(phoneButton.attributes('aria-pressed')).toBe('false');
    expect(wrapper.find('.html-stage.view-desktop').exists()).toBe(true);

    await phoneButton.trigger('click');
    expect(desktopButton.attributes('aria-pressed')).toBe('false');
    expect(phoneButton.attributes('aria-pressed')).toBe('true');
    expect(wrapper.find('.html-stage.view-phone').exists()).toBe(true);

    await fullscreenButton.trigger('click');
    const dialog = wrapper.get('dialog').element as HTMLDialogElement;
    expect(dialog.open || dialog.hasAttribute('open')).toBe(true);

    wrapper.unmount();
  });
});

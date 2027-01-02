// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';

import type { ChatPaneServices } from '@pkg/pages/chat/services/pane/ChatPaneServices';

const ipcInvokeMock = vi.fn();

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke:         (...args: unknown[]) => ipcInvokeMock(...args),
    on:             vi.fn(),
    removeListener: vi.fn(),
  },
}));

import ChatPaneFileBody from '@pkg/pages/chat/components/artifact/pane/ChatPaneFileBody.vue';
import InlineHtmlPreview from '@pkg/pages/chat/components/files/InlineHtmlPreview.vue';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHtmlServices(docs: Record<string, { name: string; path: string; versionId: string; source: string }>) {
  const release = vi.fn();
  const stopWatch = vi.fn();
  const load = vi.fn(async(targetId: string) => {
    const doc = docs[targetId];
    if (!doc) throw new Error(`Unknown fixture fileId: ${ targetId }`);
    return {
      view: {
        status:   'ready' as const,
        document: {
          fileId:    targetId,
          name:      doc.name,
          path:      doc.path,
          mime:      'text/html',
          versionId: doc.versionId,
          updatedAt: '2026-12-19T12:00:00Z',
        },
        body: {
          kind:         'html' as const,
          source:       doc.source,
          assetBaseUrl: `sulla-files-preview://tok-${ targetId }/${ doc.name }`,
        },
      },
      release,
    };
  });

  const services = {
    fileLoader:        { load, cancel: vi.fn() },
    createFileWatcher: vi.fn(() => ({ watch: vi.fn(), stop: stopWatch })),
    tabs:              { openUrl: vi.fn(async() => undefined) },
  } as unknown as ChatPaneServices;

  return { services, load, release, stopWatch };
}

describe('ChatPaneFileBody read-only HTML preview controls, fullscreen download, and reset on file change', () => {
  const wrappers: VueWrapper[] = [];

  beforeEach(() => {
    ipcInvokeMock.mockReset();
    ipcInvokeMock.mockImplementation(async(channel: string) => {
      if (channel === 'files-app:inspect') return { ok: true, data: { hasManifest: false } };
      return { ok: true, data: {} };
    });
  });

  afterEach(() => {
    while (wrappers.length) wrappers.pop()?.unmount();
  });

  // Story: Jonathon can switch drawer files without seeing stale preview state or retaining the prior file's preview grant
  // Asked: 2027-01-01 · Source: Epic F frozen brief and acceptance criteria
  // Catches: prior file preview continuing after a switch instead of being cancelled, released, and reset
  it('toggles Desktop/Phone view, opens fullscreen with Download busy/error wiring, and resets view and error when props.fileId changes', async() => {
    const firstDownload = deferred<boolean>();
    let downloadCallCount = 0;

    ipcInvokeMock.mockImplementation(async(channel: string) => {
      if (channel === 'files-app:inspect') return { ok: true, data: { hasManifest: false } };
      if (channel === 'files-ui:download-file') {
        downloadCallCount += 1;
        if (downloadCallCount === 1) return firstDownload.promise;
        throw new Error('Disk is full');
      }
      return { ok: true, data: {} };
    });

    const { services, load, release, stopWatch } = makeHtmlServices({
      'file-a': { name: 'landing.html', path: 'Projects/mockups/landing.html', versionId: 'v-a1', source: '<h1>Landing A</h1>' },
      'file-b': { name: 'pricing.html', path: 'Projects/mockups/pricing.html', versionId: 'v-b1', source: '<h1>Pricing B</h1>' },
    });

    const wrapper = mount(ChatPaneFileBody, {
      props:    { fileId: 'file-a', services },
      attachTo: document.body,
    });
    wrappers.push(wrapper);
    await flushPromises();
    await nextTick();

    // 1. Toolbar renders Desktop, Phone, and Full screen buttons; starts in desktop view.
    expect(wrapper.find('.cpane-html-bar[role="toolbar"]').exists()).toBe(true);
    const desktopBtn = wrapper.get('[aria-label="Desktop width for landing.html"]');
    const phoneBtn = wrapper.get('[aria-label="Phone width for landing.html"]');
    const fullscreenBtn = wrapper.get('[aria-label="Full screen preview of landing.html"]');
    const preview = wrapper.findComponent(InlineHtmlPreview);

    expect(desktopBtn.attributes('aria-pressed')).toBe('true');
    expect(phoneBtn.attributes('aria-pressed')).toBe('false');
    expect(preview.props('view')).toBe('desktop');

    // 2. Clicking Phone toggles view to 'phone'; clicking Desktop toggles back.
    await phoneBtn.trigger('click');
    await nextTick();
    expect(preview.props('view')).toBe('phone');
    expect(phoneBtn.attributes('aria-pressed')).toBe('true');
    expect(desktopBtn.attributes('aria-pressed')).toBe('false');

    await desktopBtn.trigger('click');
    await nextTick();
    expect(preview.props('view')).toBe('desktop');

    // Leave in phone view before switching files later so we verify reset.
    await phoneBtn.trigger('click');
    await nextTick();
    expect(preview.props('view')).toBe('phone');

    // 3. Clicking Full screen opens the lightbox dialog via openFullscreen.
    await fullscreenBtn.trigger('click');
    await nextTick();
    const dialog = wrapper.get('dialog.html-lightbox');
    expect((dialog.element as HTMLDialogElement).open).toBe(true);

    // 4. Fullscreen Download routes through FileDownloadAction (files-ui:download-file) with busy + error states.
    const downloadBtn = dialog.get('[aria-label="Download landing.html"]');
    await downloadBtn.trigger('click');
    await nextTick();
    expect(ipcInvokeMock).toHaveBeenCalledWith('files-ui:download-file', {
      fileId:    'file-a',
      name:      'landing.html',
      versionId: 'v-a1',
    });
    expect(preview.props('downloadBusy')).toBe(true);
    expect(downloadBtn.attributes('disabled')).toBeDefined();

    firstDownload.resolve(true);
    await flushPromises();
    await nextTick();
    expect(preview.props('downloadBusy')).toBe(false);
    expect(preview.props('downloadError')).toBe('');

    // Second download fails -> error message surfaces in the lightbox alert.
    await downloadBtn.trigger('click');
    await flushPromises();
    await nextTick();
    expect(preview.props('downloadError')).toBe('Disk is full');
    expect(dialog.get('.lightbox-error[role="alert"]').text()).toContain('Disk is full');

    // 5. Switching props.fileId to file-b resets htmlView back to 'desktop' and clears downloadError.
    await wrapper.setProps({ fileId: 'file-b' });
    await flushPromises();
    await nextTick();

    expect(services.fileLoader.cancel).toHaveBeenCalledTimes(1);
    expect(services.fileLoader.cancel).toHaveBeenCalledWith(expect.stringMatching(/^pane-/));
    expect(stopWatch).toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(1);

    const nextPreview = wrapper.findComponent(InlineHtmlPreview);
    expect(nextPreview.props('fileId')).toBe('file-b');
    expect(nextPreview.props('view')).toBe('desktop');
    expect(nextPreview.props('downloadError')).toBe('');
    expect(wrapper.get('[aria-label="Desktop width for pricing.html"]').attributes('aria-pressed')).toBe('true');
  });
});

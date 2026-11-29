// @vitest-environment jsdom
/*
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, nextTick } from 'vue';

import InlineHtmlPreview from '../../../../pages/chat/components/files/InlineHtmlPreview.vue';

const previewProps = {
  fileId: 'fixture-html-file',
  name: 'sample-preview.html',
  path: 'Projects/synthetic/sample-preview.html',
  source: '<!doctype html><html><body><h1>Safe fixture</h1></body></html>',
  view: 'desktop' as const,
};

const expectedOpenReference = {
  fileId: previewProps.fileId,
  name: previewProps.name,
  path: previewProps.path,
};

// The agent SFC test plugin doesn't inherit the app's webview custom-element
// compiler rule, so preserve the real DOM event path with this native-tag shim.
const WebviewElement = defineComponent({
  inheritAttrs: false,
  setup(_props, { attrs }) {
    return () => h('webview', attrs);
  },
});

interface ExposedInlineHtmlPreview {
  openFullscreen(trigger: HTMLElement): void;
}

const wrappers: VueWrapper[] = [];
const originalGlobalObserver = globalThis.IntersectionObserver;
const originalWindowObserver = window.IntersectionObserver;

function assignObserver(target: object, observer: unknown): void {
  if (observer === undefined) Reflect.deleteProperty(target, 'IntersectionObserver');
  else Object.defineProperty(target, 'IntersectionObserver', { configurable: true, writable: true, value: observer });
}

async function mountPreview(): Promise<VueWrapper> {
  const wrapper = mount(InlineHtmlPreview, {
    props: previewProps,
    global: { components: { webview: WebviewElement } },
  });
  wrappers.push(wrapper);
  await nextTick();
  return wrapper;
}

function openFullscreen(wrapper: VueWrapper): void {
  (wrapper.vm as unknown as ExposedInlineHtmlPreview).openFullscreen(document.createElement('button'));
}

function dispatchWebviewEvent(webview: Element, name: string, properties: Record<string, unknown> = {}): void {
  const event = new Event(name);
  for (const [key, value] of Object.entries(properties)) {
    Object.defineProperty(event, key, { configurable: true, value });
  }
  webview.dispatchEvent(event);
}

beforeEach(() => {
  vi.useFakeTimers();
  assignObserver(globalThis, undefined);
  assignObserver(window, undefined);
});

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
  vi.clearAllTimers();
  assignObserver(globalThis, originalGlobalObserver);
  assignObserver(window, originalWindowObserver);
  vi.useRealTimers();
});

describe('InlineHtmlPreview guest readiness errors', () => {
  it('shows actionable errors for a guest that never becomes ready, inline and fullscreen', async() => {
    const wrapper = await mountPreview();
    openFullscreen(wrapper);
    await nextTick();

    expect(wrapper.findAll('webview')).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(8_000);
    await nextTick();

    const errors = wrapper.findAll('[role="alert"]');
    expect(errors).toHaveLength(2);
    for (const error of errors) {
      expect(error.text()).toContain("This HTML preview couldn't load.");
      expect(error.findAll('button').map(button => button.text())).toEqual(['Reload', 'Open in tab']);
    }

    const openInTab = wrapper.findAll('.preview-error button').find(button => button.text() === 'Open in tab');
    expect(openInTab).toBeDefined();
    await openInTab?.trigger('click');
    expect(wrapper.emitted('open-in-tab')?.[0]?.[0]).toEqual(expectedOpenReference);
  });

  it.each(['inline', 'fullscreen'] as const)(
    'shows an immediate, URL-safe error for a main-frame did-fail-load in the %s guest',
    async(guestId) => {
      const wrapper = await mountPreview();
      if (guestId === 'fullscreen') {
        openFullscreen(wrapper);
        await nextTick();
      }

      const guests = wrapper.findAll('webview');
      const webview = guestId === 'inline' ? guests[0] : guests[1];
      expect(webview).toBeDefined();
      dispatchWebviewEvent(webview!.element, 'did-fail-load', {
        errorCode: -2,
        errorDescription: 'ERR_CONNECTION_RESET data:text/html;charset=utf-8,DO_NOT_LEAK',
        isMainFrame: true,
      });
      await nextTick();

      expect(wrapper.get('[role="alert"]').text()).toContain("This HTML preview couldn't load.");
      expect(wrapper.get('[role="alert"]').text()).toContain('ERR_CONNECTION_RESET');
      expect(wrapper.text()).not.toContain('data:text/html;charset=utf-8,DO_NOT_LEAK');
      expect(wrapper.get('[role="alert"]').findAll('button').map(button => button.text())).toEqual(['Reload', 'Open in tab']);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    ['Electron ABORTED', -3, true],
    ['a subframe failure', -2, false],
  ] as const)('ignores %s without surfacing an error', async(_description, errorCode, isMainFrame) => {
    const wrapper = await mountPreview();
    dispatchWebviewEvent(wrapper.get('webview').element, 'did-fail-load', {
      errorCode,
      errorDescription: 'ERR_FAILED',
      isMainFrame,
    });
    await nextTick();

    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each(['dom-ready', 'did-finish-load'])('%s clears the shared timeout once a guest is ready', async(eventName) => {
    const wrapper = await mountPreview();
    dispatchWebviewEvent(wrapper.get('webview').element, eventName);
    await nextTick();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(8_000);
    await nextTick();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it('shares one timer between inline and fullscreen guests and clears it when both are ready', async() => {
    const wrapper = await mountPreview();
    openFullscreen(wrapper);
    await nextTick();
    const guests = wrapper.findAll('webview');

    dispatchWebviewEvent(guests[1].element, 'did-attach');
    expect(vi.getTimerCount()).toBe(1);
    dispatchWebviewEvent(guests[0].element, 'dom-ready');
    expect(vi.getTimerCount()).toBe(1);
    dispatchWebviewEvent(guests[1].element, 'dom-ready');
    await nextTick();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it('clears the outstanding watchdog when the preview unmounts', async() => {
    const wrapper = await mountPreview();
    expect(vi.getTimerCount()).toBe(1);

    wrapper.unmount();

    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the error and starts a fresh timeout when Reload replaces the guest', async() => {
    const wrapper = await mountPreview();
    const firstGuest = wrapper.get('webview').element;
    dispatchWebviewEvent(firstGuest, 'did-fail-load', {
      errorCode: -2,
      errorDescription: 'ERR_FAILED',
      isMainFrame: true,
    });
    await nextTick();

    expect(wrapper.get('[role="alert"]').text()).toContain('ERR_FAILED');
    await wrapper.get('.preview-error button').trigger('click');
    await nextTick();

    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.get('webview').element).not.toBe(firstGuest);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(7_999);
    await nextTick();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await nextTick();
    expect(wrapper.get('[role="alert"]').text()).toContain("This HTML preview couldn't load.");
  });
});

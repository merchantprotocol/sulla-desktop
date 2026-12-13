// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';

const ipc = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: ipc.invoke } }));

import { useFocusGuard } from '@pkg/composables/useFocusGuard';

function makeVisible(el: HTMLElement): void {
  Object.defineProperty(el, 'getClientRects', {
    configurable: true,
    value: () => [{ width: 100, height: 24 }],
  });
}

function mountGuardedComposer() {
  const Harness = defineComponent({
    setup() {
      const textareaRef = ref<HTMLTextAreaElement | null>(null);
      useFocusGuard(textareaRef);
      return () => h('div', [
        h('textarea', { ref: textareaRef, 'data-testid': 'composer' }),
        h('button', { type: 'button', 'data-testid': 'other-control' }, 'Other'),
      ]);
    },
  });
  const wrapper = mount(Harness, { attachTo: document.body });
  const textarea = wrapper.get('[data-testid="composer"]').element as HTMLTextAreaElement;
  const other = wrapper.get('[data-testid="other-control"]').element as HTMLButtonElement;
  makeVisible(textarea);
  return { wrapper, textarea, other };
}

describe('useFocusGuard', () => {
  // Advance monotonically across tests so ChromeActivity.shared()'s lastChromeActionAt never sits in the future.
  let baseTime = Date.parse('2026-12-12T10:00:00Z');

  beforeEach(() => {
    vi.useFakeTimers();
    baseTime += 60_000;
    vi.setSystemTime(baseTime);
    ipc.invoke.mockReset();
    ipc.invoke.mockResolvedValue(true);
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('reclaims focus after window blur while the guarded textarea is activeElement (T1-6)', async() => {
    // risk: native WebContentsView focus steal fires window blur without blurring activeElement inside the isolated chat tab.
    const { wrapper, textarea } = mountGuardedComposer();
    textarea.focus();
    expect(document.activeElement).toBe(textarea);
    const focusSpy = vi.spyOn(textarea, 'focus');
    vi.advanceTimersByTime(1_000);

    window.dispatchEvent(new Event('blur'));
    await vi.advanceTimersByTimeAsync(120);

    expect(ipc.invoke).toHaveBeenCalledWith('browser-tab-view:reclaim-chrome-focus');
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    wrapper.unmount();
  });

  it('reclaims focus after element blur with no recent human chrome action (T1-6)', async() => {
    // risk: focus steal that blurs the textarea directly must also restore focus after RECLAIM_DELAY_MS.
    const { wrapper, textarea } = mountGuardedComposer();
    textarea.focus();
    const focusSpy = vi.spyOn(textarea, 'focus');
    vi.advanceTimersByTime(1_000);

    textarea.blur();
    await vi.advanceTimersByTimeAsync(120);

    expect(ipc.invoke).toHaveBeenCalledWith('browser-tab-view:reclaim-chrome-focus');
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    wrapper.unmount();
  });

  it('does not steal focus on window blur when the textarea is not activeElement (T1-7)', async() => {
    // risk: window blur when user was not typing in the composer must never hijack focus into the textarea.
    const { wrapper, textarea } = mountGuardedComposer();
    const focusSpy = vi.spyOn(textarea, 'focus');
    vi.advanceTimersByTime(1_000);

    expect(document.activeElement).not.toBe(textarea);
    window.dispatchEvent(new Event('blur'));
    await vi.advanceTimersByTimeAsync(200);

    expect(ipc.invoke).not.toHaveBeenCalled();
    expect(focusSpy).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it.each([
    { name: 'pointerdown', fire: () => window.dispatchEvent(new Event('pointerdown')) },
    { name: 'Tab key', fire: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' })) },
    { name: 'Escape key', fire: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) },
    { name: 'Enter key', fire: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })) },
    { name: 'Meta shortcut', fire: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true })) },
    { name: 'Ctrl shortcut', fire: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true })) },
  ])('respects legitimate human $name before window or textarea blur (T1-7)', async({ fire }) => {
    // risk: intentional keyboard/pointer navigation must never be snapped back to the composer.
    const { wrapper, textarea } = mountGuardedComposer();
    textarea.focus();
    const focusSpy = vi.spyOn(textarea, 'focus');
    vi.advanceTimersByTime(1_000);

    fire();
    window.dispatchEvent(new Event('blur'));
    textarea.blur();
    await vi.advanceTimersByTimeAsync(200);

    expect(ipc.invoke).not.toHaveBeenCalled();
    expect(focusSpy).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('does not steal focus when focus moved to another chrome control (T1-7)', async() => {
    // risk: clicking another chrome control inside the tab must keep focus on that control.
    const { wrapper, textarea, other } = mountGuardedComposer();
    textarea.focus();
    const focusSpy = vi.spyOn(textarea, 'focus');
    vi.advanceTimersByTime(1_000);

    textarea.dispatchEvent(new Event('blur'));
    other.focus();
    await vi.advanceTimersByTimeAsync(200);

    expect(ipc.invoke).not.toHaveBeenCalled();
    expect(focusSpy).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('does not refocus when main denies reclaim (e.g. click in visible browser page or OS app switch) (T1-7)', async() => {
    // risk: main returning false means the human intentionally left the chrome; renderer must obey.
    ipc.invoke.mockResolvedValue(false);
    const { wrapper, textarea } = mountGuardedComposer();
    textarea.focus();
    const focusSpy = vi.spyOn(textarea, 'focus');
    vi.advanceTimersByTime(1_000);

    window.dispatchEvent(new Event('blur'));
    await vi.advanceTimersByTimeAsync(200);

    expect(ipc.invoke).toHaveBeenCalledWith('browser-tab-view:reclaim-chrome-focus');
    expect(focusSpy).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('removes window blur listener and cancels pending timers on unmount', async() => {
    // risk: leaked window listeners after tab unmount could fire IPC or focus calls for stale components.
    const { wrapper, textarea } = mountGuardedComposer();
    textarea.focus();
    vi.advanceTimersByTime(1_000);

    window.dispatchEvent(new Event('blur'));
    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(200);
    expect(ipc.invoke).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('blur'));
    await vi.advanceTimersByTimeAsync(200);
    expect(ipc.invoke).not.toHaveBeenCalled();
  });
});

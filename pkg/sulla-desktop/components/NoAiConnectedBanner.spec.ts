// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: Jonathon sees the chat he had open as soon as Sulla starts (2026-12-15).
// Source: review fix S3 on PR #3965. The vault-locked banner used to dispatch
// sulla:no-ai-banner=true, which hid the restored chat tab on every launch where the vault
// briefly reported locked. ShellTabRevealGate owns the vault overlay (with its debounce);
// only "connect a model" may move the chat out of the way.

import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import NoAiConnectedBanner from './NoAiConnectedBanner.vue';

const fixture = vi.hoisted(() => ({
  answers: {} as Record<string, unknown>,
  ipc:     {
    invoke:         vi.fn(),
    on:             vi.fn(),
    removeListener: vi.fn(),
    send:           vi.fn(),
  },
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: fixture.ipc }));
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn(() => Promise.resolve()) }) }));

/** Records every sulla:no-ai-banner detail the banner dispatches, in order. */
class BannerEventRecorder {
  readonly details: boolean[] = [];
  private readonly listener = (event: Event) => { this.details.push((event as CustomEvent<boolean>).detail) };
  start(): void { window.addEventListener('sulla:no-ai-banner', this.listener) }
  stop(): void { window.removeEventListener('sulla:no-ai-banner', this.listener) }
}

describe('NoAiConnectedBanner · sulla:no-ai-banner (S3)', () => {
  let recorder: BannerEventRecorder;
  let wrapper: VueWrapper | undefined;

  const mountWith = async(answers: Record<string, unknown>) => {
    fixture.answers = answers;
    wrapper = mount(NoAiConnectedBanner);
    await flushPromises();
    return wrapper;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    fixture.ipc.invoke.mockImplementation((channel: string) => Promise.resolve(fixture.answers[channel]));
    recorder = new BannerEventRecorder();
    recorder.start();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    recorder.stop();
    fixture.ipc.invoke.mockReset();
    vi.useRealTimers();
  });

  it('a locked vault shows the unlock banner but never dispatches true, so the chat tab stays shown', async() => {
    // risk: the restored chat is hidden at launch whenever the vault reports locked
    const banner = await mountWith({ 'vault:is-unlocked': false, 'vault:is-setup': true });

    expect(banner.find('.vault-locked').exists()).toBe(true);
    expect(recorder.details).not.toContain(true);
    expect(recorder.details.at(-1)).toBe(false);
  });

  it('only "connect a model" dispatches true', async() => {
    // risk: with no model connected the chat covers the connect prompt
    const banner = await mountWith({
      'vault:is-unlocked':              true,
      'first-run-ai:connection-status': { connected: false, loading: false },
      'first-run-state:get':            null,
    });

    expect(banner.find('.no-ai:not(.vault-locked)').exists()).toBe(true);
    expect(recorder.details.at(-1)).toBe(true);
  });

  it('a connected model with an unlocked vault dispatches false', async() => {
    // risk: the chat is hidden behind a banner that is not even shown
    const banner = await mountWith({
      'vault:is-unlocked':              true,
      'first-run-ai:connection-status': { connected: true, loading: false },
      'first-run-state:get':            null,
    });

    expect(banner.find('.no-ai').exists()).toBe(false);
    expect(recorder.details).not.toContain(true);
  });
});

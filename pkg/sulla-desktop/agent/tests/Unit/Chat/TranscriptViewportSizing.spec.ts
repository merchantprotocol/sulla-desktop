// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import '../../Support/TestHomeEnv';

import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import Transcript from '@pkg/pages/chat/components/transcript/Transcript.vue';
import { TranscriptWindowingController } from '@pkg/pages/chat/components/transcript/TranscriptWindowingController';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import { CHAT_ACTION_TOAST_KEY, ChatActionToastController } from '@pkg/pages/chat/services/browser/ChatActionToastController';
import { INLINE_BROWSER_SESSION_STORE_KEY, InlineBrowserSessionStore } from '@pkg/pages/chat/services/browser/InlineBrowserSessionStore';
import { asMessageId } from '@pkg/pages/chat/types/chat';

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: vi.fn((channel: string) => Promise.resolve(channel === 'decisions:list' ? [] : undefined)),
    send: vi.fn(), sendSync: vi.fn(), on: vi.fn(), removeListener: vi.fn(),
  },
}));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

class CapturingResizeObserver implements ResizeObserver {
  static readonly instances: CapturingResizeObserver[] = [];
  readonly observed = new Set<Element>();

  constructor(private readonly callback: ResizeObserverCallback) {
    CapturingResizeObserver.instances.push(this);
  }

  observe(target: Element): void { this.observed.add(target); }
  unobserve(target: Element): void { this.observed.delete(target); }
  disconnect(): void { this.observed.clear(); }
  trigger(target: Element): void {
    this.callback([{ target } as ResizeObserverEntry], this);
  }
}

afterEach(() => {
  CapturingResizeObserver.instances.length = 0;
  vi.unstubAllGlobals();
});

describe('Transcript viewport sizing', () => {
  // Story: Jonathon sees a new chat's transcript immediately when its tab becomes visible
  // Asked: 2026-12-14 · Source: owner report in epic/new-chat-tab-opens-fast brief
  // Catches: a transcript first measured at zero height stays windowed to one row after its WebContentsView receives its real size
  it('expands the window when a zero-height scroller is later sized without a scroll event', () => {
    let resizeObserver!: CapturingResizeObserver;
    const controller = new TranscriptWindowingController<number>({
      idOf: item => String(item),
      anchorMessageIdOf: item => String(item),
      estimateHeightOf: () => 40,
      onChange: () => undefined,
      overscan: 0,
      resizeObserverFactory: callback => (resizeObserver = new CapturingResizeObserver(callback)),
    });
    const items = Array.from({ length: 200 }, (_, index) => index);
    let clientHeight = 0;
    const scroller = {
      scrollTop: 7_200,
      get clientHeight() { return clientHeight; },
    } as HTMLElement;

    controller.setItems(items);
    controller.refreshViewport(scroller, 0);
    const collapsedCount = controller.window.end - controller.window.start;

    clientHeight = 800;
    resizeObserver.trigger(scroller);

    // 800px at 40px per row must expose all 20 rows; 19 leaves a visible viewport gap.
    expect(controller.window.end - controller.window.start).toBe(20);
    expect(controller.window.end - controller.window.start).toBeGreaterThan(collapsedCount);
    expect(controller.visibleItems.at(-1)).toBe(199);
  });

  function mountSizedTranscript() {
    vi.stubGlobal('ResizeObserver', CapturingResizeObserver);
    let animationFramesRun = 0;
    vi.stubGlobal('requestAnimationFrame', vi.fn((_callback: FrameRequestCallback) => 1));
    const chat = new ChatController();
    for (let index = 0; index < 200; index += 1) {
      chat.appendMessage({
        id: asMessageId(`viewport-message-${ index }`),
        kind: 'user',
        createdAt: index + 1,
        text: `Synthetic message ${ index }`,
      });
    }
    const wrapper = mount(Transcript, {
      props: { reportingLevel: 'info' },
      global: { provide: {
        [ChatControllerKey as symbol]: chat,
        [INLINE_BROWSER_SESSION_STORE_KEY as symbol]: new InlineBrowserSessionStore({
          invoke: () => Promise.resolve([]), on: () => undefined,
        } as any),
        [CHAT_ACTION_TOAST_KEY as symbol]: new ChatActionToastController(),
      } },
    });
    const scroller = wrapper.get('.scroller').element as HTMLElement;
    const marker = wrapper.get('.time-marker').element as HTMLElement;
    let clientHeight = 0;
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => clientHeight });
    // Mirror the controller's mounted virtual page: 200 estimated 68px user rows,
    // 199 inter-row 18px gaps, plus the fixed 40px list origin.
    const syntheticPageHeight = (200 * 68) + (199 * 18) + 40;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => syntheticPageHeight });
    Object.defineProperty(scroller, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 100 } as DOMRect),
    });
    Object.defineProperty(marker, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ bottom: 122 - scroller.scrollTop } as DOMRect),
    });
    Object.defineProperty(scroller, 'scrollTo', {
      configurable: true,
      value: ({ top }: ScrollToOptions) => {
        scroller.scrollTop = Number(top ?? 0);
        scroller.dispatchEvent(new Event('scroll'));
      },
    });
    scroller.scrollTop = 0;
    return {
      wrapper, chat, scroller,
      size: () => { clientHeight = 800; },
      animationFramesRun: () => animationFramesRun,
    };
  }

  // Story: Jonathon sees a new chat's transcript immediately when its tab becomes visible
  // Asked: 2026-12-14 · Source: owner report in epic/new-chat-tab-opens-fast brief
  // Catches: the mounted transcript remains nearly blank until a scroll/reload because sizing and bottom-follow wait on a paint callback
  it('fills and bottom-follows from physical scroll zero after its mounted scroller is sized even when animation frames never fire', async() => {
    const fixture = mountSizedTranscript();
    const { wrapper, chat, scroller } = fixture;
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();
    const collapsedCount = wrapper.findAll('.report-entry').length;
    expect(scroller.scrollTop).toBe(0);

    fixture.size();
    for (const observer of CapturingResizeObserver.instances) observer.trigger(scroller);
    await wrapper.vm.$nextTick();
    // The ready callback follows bottom after Vue has rendered the resized range.
    await wrapper.vm.$nextTick();

    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(wrapper.findAll('.report-entry').length).toBeGreaterThan(collapsedCount);
    expect(wrapper.text()).toContain('Synthetic message 199');
    expect(fixture.animationFramesRun()).toBe(0);

    wrapper.unmount();
    chat.dispose();
  });

  // Story: Jonathon keeps their reading position when they interact with a newly opened chat before its hidden scroller is sized
  // Asked: 2026-12-14 · Source: owner direction for the S2 mounted-geometry diagnostic
  // Catches: delayed sizing overrides a real reader gesture and jumps an intentionally unpinned transcript to the newest message
  it('does not bottom-follow a user-inhibited mounted scroller when delayed sizing arrives', async() => {
    const fixture = mountSizedTranscript();
    const { wrapper, chat, scroller } = fixture;
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();
    const collapsedCount = wrapper.findAll('.report-entry').length;
    expect(scroller.scrollTop).toBe(0);

    scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -120 }));
    scroller.dispatchEvent(new Event('scroll'));
    fixture.size();
    for (const observer of CapturingResizeObserver.instances) observer.trigger(scroller);
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();

    expect(scroller.scrollTop).toBe(0);
    expect(wrapper.findAll('.report-entry').length).toBeGreaterThan(collapsedCount);
    expect(wrapper.text()).not.toContain('Synthetic message 199');
    expect(fixture.animationFramesRun()).toBe(0);

    wrapper.unmount();
    chat.dispose();
  });
});

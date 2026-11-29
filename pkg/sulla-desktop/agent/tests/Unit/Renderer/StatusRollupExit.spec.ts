// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';

import StatusRollup from '@pkg/pages/chat/components/composer/StatusRollup.vue';
import type { StatusRollupItem } from '@pkg/pages/chat/components/composer/StatusRollupQueue';

let wrapper: VueWrapper | undefined;
const originalHidden = Object.getOwnPropertyDescriptor(document, 'hidden');

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  if (originalHidden) Object.defineProperty(document, 'hidden', originalHidden);
  else Reflect.deleteProperty(document, 'hidden');
  vi.restoreAllMocks();
  vi.useRealTimers();
});

class RollupRun {
  readonly items: StatusRollupItem[] = Array.from({ length: 4 }, (_, index) => ({
    key: `item-${ index }`, threadId: 'thread-1', agentId: `agent-${ index }`, agentName: `Worker ${ index }`,
    text: `Work ${ index }`, observedAt: Date.now() + index,
  }));

  async start(): Promise<VueWrapper> {
    wrapper = mount(StatusRollup, {
      attachTo: document.body,
      props: { threadId: 'thread-1', active: true, runEpoch: 0, checkIns: [this.items[0]!] },
    });
    await nextTick();
    for (let count = 2; count <= this.items.length; count += 1) {
      await wrapper.setProps({ checkIns: this.items.slice(0, count) });
      await vi.advanceTimersByTimeAsync(1_300);
      await nextTick();
    }

    return wrapper;
  }

  visibleTexts(view: VueWrapper): string[] {
    return this.items.map(item => item.text).filter(text => view.text().includes(text));
  }
}

describe('StatusRollup trail exit', () => {
  // risk: lingering activity — displaced check-ins leave the trail instead of piling up beside the live line.
  it('keeps only the live line and the two most recent displaced check-ins', async() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    const run = new RollupRun();
    const view = await run.start();

    expect(run.visibleTexts(view)).toEqual(['Work 1', 'Work 2', 'Work 3']);
  });

  // risk: lingering activity — a finished run must not leave its status trail over the next reply.
  it('clears the live line and trail when the run ends, and a new run starts without the old trail', async() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    const run = new RollupRun();
    const view = await run.start();

    await view.setProps({ active: false });
    await nextTick();
    expect(run.visibleTexts(view)).toEqual([]);

    const fresh: StatusRollupItem = { ...run.items[0]!, key: 'fresh', text: 'Fresh run work', observedAt: Date.now() };
    await view.setProps({ active: true, runEpoch: 1, checkIns: [fresh] });
    await vi.advanceTimersByTimeAsync(1_300);
    await nextTick();
    expect(view.text()).toContain('Fresh run work');
    expect(run.visibleTexts(view)).toEqual([]);
  });

  // risk: lingering activity — Stop/run-end signalled for this thread clears the roll-up even before props update.
  it('clears immediately on this thread’s run-ended event and ignores other threads', async() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    const run = new RollupRun();
    const view = await run.start();

    window.dispatchEvent(new CustomEvent('sulla:chat-run-ended', { detail: { threadId: 'other-thread' } }));
    await nextTick();
    expect(run.visibleTexts(view)).toEqual(['Work 1', 'Work 2', 'Work 3']);

    window.dispatchEvent(new CustomEvent('sulla:chat-run-ended', { detail: { threadId: 'thread-1' } }));
    await nextTick();
    expect(run.visibleTexts(view)).toEqual([]);
  });
});

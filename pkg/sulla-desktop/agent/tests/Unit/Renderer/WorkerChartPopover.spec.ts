// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';

const usageInvoke = vi.hoisted(() => vi.fn());
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: usageInvoke } }));

import WorkerChart from '../../../../pages/chat/components/workerChart/WorkerChart.vue';
import WorkerChartPopover from '../../../../pages/chat/components/workerChart/WorkerChartPopover.vue';
import type { WorkerChartAgent } from '../../../../pages/chat/components/workerChart/workerChartModel';

const workerChartCssPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../pages/chat/components/workerChart/workerChart.css');
const workerChartCss = readFileSync(workerChartCssPath, 'utf8');
const appButtonDefaults = `
  :root { --outline-width: 1px; }
  button { display: inline-block; padding: 0 21px; border-radius: 4px; color: #fff; line-height: 40px; min-height: 40px; }
  button { margin: var(--outline-width); }
`;

let wrapper: VueWrapper | null = null;
let stylesheet: HTMLStyleElement | null = null;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  stylesheet?.remove();
  stylesheet = null;
  document.body.innerHTML = '';
  document.documentElement.classList.remove('dark');
  vi.clearAllMocks();
  vi.useRealTimers();
});

const usageSummary = (threadId: string, cacheReadTokens = 8) => ({
  threadId, provider: 'claude-code', turns: 1, inputTokens: 10, freshInputTokens: 2,
  cacheReadTokens, cacheWriteTokens: 0, outputTokens: 1, reasoningTokens: 0,
  estimatedCostUsd: 0.2, cacheHitRate: 0.8, newSessions: 1, resumedSessions: 0,
});

const popoverProps = (usageThreadId?: string) => ({
  id: 'worker-chart-popover',
  agent: { id: 'job-1:0', usageThreadId, name: 'Worker', initials: 'W', state: 'working' as const },
  usageThreadId,
  selected: true,
  ready: true,
  pageHidden: false,
  style: {},
});

describe('WorkerChartPopover', () => {
  it('keeps the teleported Open button at the approved size with its palette available in both themes', async () => {
    // risk: chart usability and contrast — global button defaults must not enlarge or offset Open outside its chart root.
    stylesheet = document.createElement('style');
    stylesheet.textContent = `${appButtonDefaults}\n${workerChartCss}`;
    document.head.appendChild(stylesheet);

    const root: WorkerChartAgent = {
      id: 'root', name: 'Sulla', initials: 'S', state: 'working',
      children: [{ id: 'worker-1', name: 'Review worker', initials: 'RW', state: 'working' }],
    };
    wrapper = mount(WorkerChart, { props: { root, chatColumnWidth: 1_000 }, attachTo: document.body });
    await wrapper.get('[data-agent-id="worker-1"]').trigger('click');
    await nextTick();

    const popover = document.body.querySelector<HTMLElement>('.worker-chart__popover');
    const openButton = popover?.querySelector<HTMLButtonElement>('.worker-chart__open');
    expect(popover?.parentElement).toBe(document.body);
    expect(getComputedStyle(popover!).getPropertyValue('--mk-ac')).not.toBe('');
    // On-accent text now follows the active theme token instead of a hard-coded light/dark pair.
    expect(getComputedStyle(popover!).getPropertyValue('--mk-on-ac')).toBe('var(--text-on-accent)');
    expect(openButton).not.toBeNull();
    // Open is at least 32px tall and grows to wrap a long label (#3076) instead of clipping it.
    expect(getComputedStyle(openButton!).height).toBe('auto');
    expect(getComputedStyle(openButton!).minHeight).toBe('32px');
    expect(Number.parseFloat(getComputedStyle(openButton!).margin)).toBe(0);

  });

  it('hides Open for provider-native activity that has no Sulla conversation to open', async() => {
    const base = popoverProps();
    wrapper = mount(WorkerChartPopover, {
      props: { ...base, agent: { ...base.agent, canOpen: false } },
    });
    await flushPromises();

    expect(wrapper.find('.worker-chart__open').exists()).toBe(false);
  });

  it('queries usage for the chart node thread rather than its job/task row key', async() => {
    // risk: thread isolation — the chart row key must not be mistaken for a provider conversation id.
    usageInvoke.mockResolvedValue(usageSummary('worker-thread'));
    const root: WorkerChartAgent = {
      id: 'chat:root-thread', usageThreadId: 'root-thread', name: 'Sulla', initials: 'S', state: 'working',
      children: [{ id: 'job-1:0', usageThreadId: 'worker-thread', name: 'Worker', initials: 'W', state: 'working' }],
    };
    wrapper = mount(WorkerChart, { props: { root, chatColumnWidth: 1_000 }, attachTo: document.body });
    const node = wrapper.get('[data-agent-id="job-1:0"]');
    expect(node.attributes('data-thread-id')).toBe('worker-thread');
    await node.trigger('click');
    await flushPromises();
    expect(usageInvoke).toHaveBeenCalledExactlyOnceWith('usage:agent-thread-summary', 'worker-thread');
  });

  it('refreshes only the selected thread every 25 seconds and clears the timer on unmount', async() => {
    // risk: freshness and resource lifecycle — selected usage refreshes with IPC headroom and leaves no timer behind.
    vi.useFakeTimers();
    usageInvoke.mockResolvedValue(usageSummary('worker-thread'));
    wrapper = mount(WorkerChartPopover, { props: popoverProps('worker-thread') });
    await flushPromises();

    expect(usageInvoke).toHaveBeenCalledExactlyOnceWith('usage:agent-thread-summary', 'worker-thread');
    expect(wrapper.find('.worker-chart__tokens-rows').text()).toContain('8');
    vi.advanceTimersByTime(25_000);
    await flushPromises();
    expect(usageInvoke).toHaveBeenCalledTimes(2);

    wrapper.unmount();
    wrapper = null;
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(usageInvoke).toHaveBeenCalledTimes(2);
  });

  it('uses an empty summary without querying or throwing when a chart node has no thread id', async() => {
    // risk: missing identity — root or incomplete nodes must not dereference a null usage summary.
    const errors: unknown[] = [];
    wrapper = mount(WorkerChartPopover, {
      props: popoverProps(undefined),
      global: { config: { errorHandler: error => { errors.push(error) } } },
    });
    await flushPromises();

    expect(wrapper.exists()).toBe(true);
    expect(errors).toHaveLength(0);
    expect(usageInvoke).not.toHaveBeenCalled();
  });

  it('ignores an older thread response after the selected chart node changes', async() => {
    // risk: cross-thread leakage — a slow prior lookup must never replace the newly selected worker's usage.
    vi.useFakeTimers();
    let resolveOld!: (value: unknown) => void;
    usageInvoke
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
      .mockResolvedValueOnce(usageSummary('new-thread', 20));
    wrapper = mount(WorkerChartPopover, { props: popoverProps('old-thread') });
    await nextTick();
    await wrapper.setProps({ usageThreadId: 'new-thread' });
    await flushPromises();
    expect(wrapper.find('.worker-chart__tokens-rows').text()).toContain('20');

    resolveOld(usageSummary('old-thread', 99));
    await flushPromises();
    expect(wrapper.find('.worker-chart__tokens-rows').text()).toContain('20');
    expect(wrapper.find('.worker-chart__tokens-rows').text()).not.toContain('99');
    wrapper.unmount();
    wrapper = null;
    expect(vi.getTimerCount()).toBe(0);
  });
});

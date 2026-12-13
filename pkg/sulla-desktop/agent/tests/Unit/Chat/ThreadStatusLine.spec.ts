// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computed, nextTick, ref } from 'vue';

import { WindowTabStripState, windowTabStripKey } from '@pkg/composables/WindowTabStripState';
import ThreadStatusLine from '@pkg/pages/chat/components/composer/ThreadStatusLine.vue';
import { THREAD_AGENT_ACTIVITY_KEY } from '@pkg/pages/chat/composables/useThreadAgentActivity';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn((): Promise<any> => Promise.resolve({ ok: true })) }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke, send: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));

const row = (state: string, extra: Record<string, unknown> = {}) => ({
  key:                'job-1:0',
  jobId:              'job-1',
  taskIndex:          0,
  parentJobId:        null,
  parentTaskIndex:    null,
  rootThreadId:       'thread-1',
  threadId:           'child-1',
  depth:              0,
  agentId:            'codex-sol-worker',
  label:              'Fix CI on #4323',
  visibility:         'hidden',
  state,
  stateReason:        null,
  killedByHuman:      false,
  waitingOnChildren:  0,
  startedAt:          '2026-11-14T20:00:00Z',
  endedAt:            null,
  lastActivityAt:     new Date(Date.now() - 600_000).toISOString(),
  lastCheckinAt:      null,
  lastCheckinSummary: null,
  canMessage:         true,
  canStop:            true,
  canOpen:            true,
  ...extra,
});

const mountedWrappers: { unmount: () => void }[] = [];

function mountLine(rows: any[], opts: {
  running?:         boolean;
  heartbeat?:       number | { enabled: boolean; intervalMinutes: number | null; nextAt?: number | null; paused?: boolean } | null;
  statusReport?:    string | null;
  tabStrip?:        WindowTabStripState;
  backendThreadId?: string;
  threadActivity?:  any;
} = {}) {
  const heartbeatValue = typeof opts.heartbeat === 'number'
    ? { intervalMinutes: opts.heartbeat }
    : (opts.heartbeat ?? null);
  const statusReport = ref<string | null>(opts.statusReport ?? null);
  const controller = {
    isRunning:       computed(() => !!opts.running),
    messages:        computed(() => []),
    heartbeat:       ref(heartbeatValue),
    statusReport,
    setStatusReport: vi.fn((next: string | null) => { statusReport.value = next }),
  };
  const client = { snapshot: ref({ version: 1, generatedAt: '', rows }), apply: vi.fn() };
  const backendThreadId = ref<string | undefined>(opts.backendThreadId ?? 'thread-1');
  const provide: Record<PropertyKey, unknown> = {
    [ChatControllerKey as symbol]:      controller,
    [AGENT_STATE_CLIENT_KEY as symbol]: client,
    [windowTabStripKey as symbol]:      opts.tabStrip ?? new WindowTabStripState(window, ipcRenderer),
    'chat:activity-context':            { tabId: 'tab-1', backendThreadId },
  };
  if (opts.threadActivity) {
    provide[THREAD_AGENT_ACTIVITY_KEY as symbol] = opts.threadActivity;
  }
  const wrapper = mount(ThreadStatusLine, {
    attachTo: document.body,
    global:   { provide },
  });
  mountedWrappers.push(wrapper);
  return Object.assign(wrapper, { controller, client, backendThreadId });
}

afterEach(() => {
  while (mountedWrappers.length > 0) {
    mountedWrappers.pop()?.unmount();
  }
  document.body.innerHTML = '';
  invoke.mockClear();
  vi.useRealTimers();
});

describe('the activity line above the message box', () => {
  // risk: the main thread showed nothing while agents worked or sat silent
  it('shows the waiting manager and all three active children without expanding the manager', async() => {
    const manager = row('parked', { jobId: 'manager', key: 'manager:0', waitingOnChildren: 3, label: 'Manager' });
    const children = [1, 2, 3].map(index => row('working', { jobId: `child-${ index }`, key: `child-${ index }:0`, parentJobId: 'manager', parentTaskIndex: 0, label: `Child ${ index }` }));
    const w = mountLine([manager, ...children], { heartbeat: 20 });
    expect(w.find('.ta-line').text()).toContain('3 agents running');
    expect(w.find('.ta-line').text()).toContain('1 agent waiting');
    await w.find('.ta-line').trigger('click');
    const names = w.findAll('.ta-name').map(name => name.text());
    expect(names.filter(name => name.startsWith('Manager') || name.startsWith('Child '))).toHaveLength(4);
    for (const child of children) expect(w.text()).toContain(child.label);
    w.unmount();
  });

  it('hides the pinned strip cleanly in Idle while reporting idle to the tab strip (T2-5)', () => {
    const tabStrip = new WindowTabStripState(window, ipcRenderer);
    const w = mountLine([], { tabStrip });

    expect(w.find('.ta').exists()).toBe(false);
    expect(tabStrip.readActivity('tab-1').snapshot?.state).toBe('idle');
    w.unmount();
  });

  it('renders Waiting with plain-English reason, live 1s ticking countdown, waking now… expiry, and per-child tray countdowns (T2-2, BI-2, BI-3)', async() => {
    vi.useFakeTimers();
    const start = Date.UTC(2026, 11, 13, 18, 0, 0);
    vi.setSystemTime(start);
    const tabStrip = new WindowTabStripState(window, ipcRenderer);

    const ciSoon = row('parked', {
      key:         'job-ci:0',
      jobId:       'job-ci',
      label:       'Coding Manager',
      stateReason: 'scheduled wake-up',
      waitReason:  'FE CI running on cecd3fb',
      wakeAt:      new Date(start + 3_000).toISOString(),
    });
    const slowLater = row('parked', {
      key:         'job-slow:0',
      jobId:       'job-slow',
      label:       'Deploy Watcher',
      stateReason: 'scheduled wake-up',
      waitReason:  'Staging rollout health check',
      wakeAt:      new Date(start + 134_000).toISOString(),
    });
    const w = mountLine([slowLater, ciSoon], { tabStrip });

    expect(w.find('.ta').classes()).toContain('state-waiting');
    expect(w.find('.ta-lead').text()).toBe('Waiting');
    expect(w.find('.ta-part').text()).toContain('FE CI running on cecd3fb');
    expect(w.find('.ta-countdown').text()).toBe('wakes in 3s');
    expect(tabStrip.readActivity('tab-1').snapshot?.state).toBe('waiting');

    // Open tray: verify each child shows its own countdown.
    await w.find('.ta-line').trigger('click');
    const countdowns = w.findAll('.ta-last .mono-cd').map(el => el.text());
    expect(countdowns).toContain('wakes in 2m 14s');
    expect(countdowns).toContain('wakes in 3s');

    // Advance 1s: countdown ticks down cleanly.
    vi.advanceTimersByTime(1_000);
    await nextTick();
    expect(w.find('.ta-countdown').text()).toBe('wakes in 2s');

    // Advance past deadline: shows "waking now…", never negative.
    vi.advanceTimersByTime(4_000);
    await nextTick();
    expect(w.find('.ta-countdown').text()).toBe('waking now…');
    expect(w.find('.ta-countdown').text()).not.toContain('-');

    w.unmount();
  });

  it('renders Monitoring state with live heartbeat countdown, STATUS_REPORT sub-line, and tab strip sync (T2-4, T2-8)', async() => {
    vi.useFakeTimers();
    const start = Date.UTC(2026, 11, 13, 18, 0, 0);
    vi.setSystemTime(start);
    const tabStrip = new WindowTabStripState(window, ipcRenderer);

    const w = mountLine([], {
      tabStrip,
      heartbeat:    { enabled: true, intervalMinutes: 15, nextAt: start + 702_000 },
      statusReport: 'Track 1 PR #3794 ready; monitoring CI checks',
    });

    expect(w.find('.ta').classes()).toContain('state-monitoring');
    expect(w.find('.ta-lead').text()).toBe('Monitoring');
    expect(w.find('.ta-part').text()).toContain('Heartbeat every 15m');
    expect(w.find('.ta-countdown').text()).toBe('next check in 11m 42s');
    expect(w.find('.ta-report-text').text()).toBe('Track 1 PR #3794 ready; monitoring CI checks');
    expect(tabStrip.readActivity('tab-1').snapshot?.state).toBe('monitoring');

    vi.advanceTimersByTime(1_000);
    await nextTick();
    expect(w.find('.ta-countdown').text()).toBe('next check in 11m 41s');

    // Transition to idle hides the strip without mutating controller.statusReport from the view watcher (M1).
    w.controller.heartbeat.value = { enabled: false, intervalMinutes: 15, nextAt: null };
    await nextTick();
    expect(w.find('.ta').exists()).toBe(false);
    expect(w.controller.setStatusReport).not.toHaveBeenCalled();
    expect(tabStrip.readActivity('tab-1').snapshot?.state).toBe('idle');

    w.unmount();
  });

  it('safely escapes long HTML/emoji wait reasons without v-html and cleans up intervals on thread switch/unmount (BI-1, BI-2, BI-3)', async() => {
    vi.useFakeTimers();
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const start = Date.UTC(2026, 11, 13, 18, 0, 0);
    vi.setSystemTime(start);
    const malicious = '  CI matrix on cecd3fb <script>alert("xss")</script> & "quoted" 🚀 ' + 'x'.repeat(220) + '  ';

    const w = mountLine([row('parked', {
      stateReason: 'scheduled wake-up',
      waitReason:  malicious,
      wakeAt:      new Date(start + 60_000).toISOString(),
    })]);

    expect(w.element.querySelector('script')).toBeNull();
    expect(w.find('.ta-part').text()).toContain('<script>alert("xss")</script>');
    expect(w.find('.ta-part').text()).toContain('🚀');

    // Open tray via window custom event from milestone pill.
    window.dispatchEvent(new CustomEvent('chat:open-status-tray', { detail: { threadId: 'thread-1', agentKey: 'job-1:0' } }));
    await nextTick();
    const tray = w.find('.ta-tray');
    expect(tray.exists()).toBe(true);
    expect(tray.attributes('id')).toBeTruthy();
    expect(w.find('.ta-line').attributes('aria-controls')).toBe(tray.attributes('id'));
    expect(w.find('.ta-facts').text()).toContain('Wait reason');
    expect(w.find('.ta-facts').text()).toContain('Scheduled wake');

    // Switching thread resets open tray and cleans up previous interval.
    w.backendThreadId.value = 'thread-2';
    await nextTick();
    expect(w.find('.ta-tray').exists()).toBe(false);
    expect(clearIntervalSpy).toHaveBeenCalled();

    w.unmount();
    clearIntervalSpy.mockRestore();
  });

  it('flags a silent agent and tells the tab strip', () => {
    const tabStrip = new WindowTabStripState(window, ipcRenderer);
    const w = mountLine([row('quiet')], { tabStrip });

    expect(w.find('.ta-line').text()).toContain('No progress');
    expect(tabStrip.readActivity('tab-1').snapshot?.state).toBe('stalled');
    expect(tabStrip.readActivity('tab-1').snapshot?.detail).toContain('stopped responding');
    w.unmount();
    expect(tabStrip.readActivity('tab-1').snapshot).toBeUndefined();
  });

  it('nudges a silent agent from its row with one click', async() => {
    const w = mountLine([row('quiet')]);
    await w.find('.ta-line').trigger('click');
    const nudge = w.findAll('.ta-btn').find(b => b.attributes('aria-label')?.startsWith('Nudge'))!;
    await nudge.trigger('click');
    expect(invoke).toHaveBeenCalledWith('agents:message-job', 'job-1', 0, expect.stringContaining('Status check'));
    w.unmount();
  });

  // risk: one stray click stopped a long-running agent
  it('needs a second click to stop an agent', async() => {
    const w = mountLine([row('working')], { running: true });
    await w.find('.ta-line').trigger('click');
    const stop = () => w.find('.ta-danger');
    await stop().trigger('click');
    expect(invoke).not.toHaveBeenCalledWith('agents:stop-job', 'job-1');
    expect(stop().text()).toBe('Stop?');
    await stop().trigger('click');
    expect(invoke).toHaveBeenCalledWith('agents:stop-job', 'job-1');
    w.unmount();
  });

  // risk: a sub-agent still running under a manager that already finished
  // showed in the left Sub-agents panel but vanished from this tray
  it('lists a live sub-agent whose parent agent has already finished', async() => {
    const parent = row('done', { label: 'Manager', endedAt: new Date().toISOString() });
    const child = row('parked', {
      key:             'job-2:0',
      jobId:           'job-2',
      threadId:        'child-2',
      label:           'Waiting worker',
      parentJobId:     'job-1',
      parentTaskIndex: 0,
      depth:           1,
      waitReason:      'Waiting on CI checks',
    });
    const w = mountLine([parent, child]);
    await w.find('.ta-line').trigger('click');
    const names = w.findAll('.ta-name').map(n => n.text());
    expect(names.some(n => n.startsWith('Waiting worker'))).toBe(true);
    expect(names.some(n => n.startsWith('Manager'))).toBe(false);
    w.unmount();
  });

  it('does not list a live sub-agent twice when its parent is live too', async() => {
    const parent = row('working', { label: 'Manager' });
    const child = row('working', { key: 'job-2:0', jobId: 'job-2', threadId: 'child-2', label: 'Worker', parentJobId: 'job-1', parentTaskIndex: 0, depth: 1 });
    const w = mountLine([parent, child], { running: true });
    await w.find('.ta-line').trigger('click');
    const names = w.findAll('.ta-name').map(n => n.text());
    expect(names).toHaveLength(2);
    expect(names.filter(name => name.startsWith('Manager'))).toHaveLength(1);
    expect(names.filter(name => name.startsWith('Worker'))).toHaveLength(1);
    w.unmount();
  });

  it('expands a row in place and sends a typed message to that agent', async() => {
    const w = mountLine([row('working')], { running: true });
    await w.find('.ta-line').trigger('click');
    await w.find('.ta-head').trigger('click');
    await nextTick();
    await w.find('.ta-msg input').setValue('skip docs-only PRs');
    await w.find('.ta-msg').trigger('submit');
    expect(invoke).toHaveBeenCalledWith('agents:message-job', 'job-1', 0, 'skip docs-only PRs');
    w.unmount();
  });

  it('shows spawned children on a promoted child-agent tab whose rootThreadId differs from backendThreadId (M6) and assigns unique tray ids (L6)', async() => {
    const promotedSelf = row('parked', {
      key:               'mgr:0',
      jobId:             'mgr',
      rootThreadId:      'thread-root',
      threadId:          'thread-child-mgr',
      waitingOnChildren: 1,
      label:             'Coding Manager',
    });
    const childWorker = row('working', {
      key:             'worker:0',
      jobId:           'worker',
      parentJobId:     'mgr',
      parentTaskIndex: 0,
      rootThreadId:    'thread-root',
      threadId:        'thread-worker',
      depth:           1,
      label:           'Builder Worker',
    });
    const threadActivity = {
      projection:    ref({ agents: [{ row: promotedSelf }, { row: childWorker }], roots: [] }),
      snapshotClock: ref(Date.now()),
      actionStatus:  ref(null),
    };

    const w1 = mountLine([], { backendThreadId: 'thread-child-mgr', threadActivity });
    const w2 = mountLine([row('working')], { backendThreadId: 'thread-1' });

    expect(w1.find('.ta').classes()).toContain('state-working');
    expect(w1.find('.ta-line').text()).toContain('Builder Worker');
    await w1.find('.ta-line').trigger('click');
    await w2.find('.ta-line').trigger('click');
    expect(w1.find('.ta-name').text()).toContain('Builder Worker');
    expect(w1.find('.ta-tray').attributes('id')).not.toBe(w2.find('.ta-tray').attributes('id'));

    w1.unmount();
    w2.unmount();
  });
});

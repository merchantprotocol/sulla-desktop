// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';

import type { AgentTraceHistoryData } from '@pkg/agent/app/Services/AgentTraceHistory';
import ChildJobMilestonePill from '@pkg/pages/chat/components/transcript/ChildJobMilestonePill.vue';
import { ChildJobMilestoneProjection } from '@pkg/pages/chat/components/transcript/ChildJobMilestoneProjection';
import Transcript from '@pkg/pages/chat/components/transcript/Transcript.vue';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import type { Message } from '@pkg/pages/chat/models/Message';
import { CHAT_ACTION_TOAST_KEY, ChatActionToastController } from '@pkg/pages/chat/services/browser/ChatActionToastController';
import { INLINE_BROWSER_SESSION_STORE_KEY, InlineBrowserSessionStore } from '@pkg/pages/chat/services/browser/InlineBrowserSessionStore';
import { asMessageId } from '@pkg/pages/chat/types/chat';
import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';
import type { AgentStateRow } from '@pkg/shared/agentState/AgentStateSnapshot';

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke:         vi.fn((channel: string) => Promise.resolve(channel === 'decisions:list' ? [] : undefined)),
    send:           vi.fn(),
    sendSync:       vi.fn(),
    on:             vi.fn(),
    removeListener: vi.fn(),
  },
}));

function agentRow(overrides: Partial<AgentStateRow> = {}): AgentStateRow {
  return {
    key:                'job-1:0',
    jobId:              'job-1',
    taskIndex:          0,
    parentJobId:        null,
    parentTaskIndex:    null,
    rootThreadId:       'thread-root',
    threadId:           'thread-child-1',
    depth:              0,
    agentId:            'codex-sol-worker',
    label:              'Coding Manager',
    visibility:         'hidden',
    state:              'working',
    stateReason:        null,
    waitReason:         null,
    wakeAt:             null,
    killedByHuman:      false,
    waitingOnChildren:  0,
    startedAt:          '2026-12-13T18:00:00Z',
    endedAt:            null,
    lastActivityAt:     '2026-12-13T18:00:30Z',
    lastCheckinAt:      null,
    lastCheckinSummary: null,
    canMessage:         true,
    canStop:            true,
    canOpen:            true,
    ...overrides,
  };
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('ChildJobMilestoneProjection (T2-9, T2-10, T2-11, BI-1..BI-3)', () => {
  const projector = new ChildJobMilestoneProjection();

  it('produces ONE deterministic milestone entry per top-level child job that updates in place across lifecycle phases (T2-9, T2-10)', () => {
    const start = Date.parse('2026-12-13T18:00:00Z');

    // Phase 1: queued/working with zero parent assistant prose (silent overheard turn).
    const working = projector.buildMilestones({
      rootThreadId: 'thread-root',
      agents:       [
        agentRow({ state: 'working', lastCheckinSummary: 'Patched focus guard and routing' }),
        // Unrelated thread must be filtered out.
        agentRow({ key: 'other:0', jobId: 'other', rootThreadId: 'other-thread', label: 'Other Thread Worker' }),
      ],
      messages: [],
      now:      start + 14_000,
    });
    expect(working).toHaveLength(1);
    expect(working[0]).toMatchObject({
      key:     'job-1:0',
      agent:   'Coding Manager',
      phase:   'working',
      chip:    'Working',
      summary: 'Patched focus guard and routing',
    });

    // Phase 2: multiple check-ins (with duplicates) + parked on agents/wait with future wakeAt.
    const histories = new Map<string, AgentTraceHistoryData>([
      ['job-1:0', {
        checkins: [
          { step: 'patch', summary: 'Patched focus guard', filesTouched: [], blockers: [], createdAt: start + 10_000 },
          { step: 'patch', summary: 'Patched focus guard', filesTouched: [], blockers: [], createdAt: start + 11_000 },
          { step: 'push', summary: 'Pushed commit cecd3fb; 2 of 4 checks green', filesTouched: [], blockers: [], createdAt: start + 20_000 },
        ],
        messages: [],
      }],
    ]);
    const wakeAt = new Date(start + 154_000).toISOString();
    const parked = projector.buildMilestones({
      rootThreadId: 'thread-root',
      agents:       [agentRow({
        state:              'parked',
        stateReason:        'scheduled wake-up',
        waitReason:         'FE CI running on cecd3fb',
        wakeAt,
        lastCheckinAt:      new Date(start + 20_000).toISOString(),
        lastCheckinSummary: 'Pushed commit cecd3fb; 2 of 4 checks green',
      })],
      traceHistories: histories,
      messages:       [],
      now:            start + 20_000,
    });
    expect(parked).toHaveLength(1);
    expect(parked[0]).toMatchObject({
      key:      'job-1:0',
      phase:    'waiting',
      chip:     'Waiting · CI',
      summary:  'FE CI running on cecd3fb',
      wakeAtMs: start + 154_000,
    });
    // Duplicate check-in was collapsed to one step.
    const patchSteps = parked[0].steps.filter(s => s.text.includes('Patched focus guard'));
    expect(patchSteps).toHaveLength(1);
    expect(parked[0].steps.some(s => s.label === 'Waiting' && s.current)).toBe(true);

    // Phase 3: completed via return_result (even with zero parent prose).
    const resultMsg = {
      id:        asMessageId('pro-1'),
      kind:      'proactive',
      createdAt: start + 222_000,
      headline:  'Background agents finished — 1/1 complete',
      body:      'Done.',
      result:    {
        items: [{
          jobId:     'job-1',
          taskIndex: 0,
          threadId:  'thread-child-1',
          label:     'Coding Manager',
          status:    'completed',
          endedAt:   start + 222_000,
          purpose:   'build',
          verdict:   'Done',
          tone:      'ok',
          outcome:   'PR #3801 passed all 4 checks + review (0 blockers)',
          report:    'Full report',
        }],
      },
    } as unknown as Message;

    const done = projector.buildMilestones({
      rootThreadId: 'thread-root',
      agents:       [agentRow({
        state:              'done',
        endedAt:            new Date(start + 222_000).toISOString(),
        lastCheckinSummary: 'Pushed commit cecd3fb; 2 of 4 checks green',
      })],
      traceHistories: histories,
      messages:       [resultMsg],
      now:            start + 225_000,
    });
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({
      key:      'job-1:0',
      phase:    'done',
      chip:     'Done',
      summary:  'PR #3801 passed all 4 checks + review (0 blockers)',
      isActive: false,
    });
  });

  it('nests descendant subworkers under a waiting manager instead of duplicating top-level pills (T2-3, T2-11)', () => {
    const start = Date.parse('2026-12-13T18:00:00Z');
    const manager = agentRow({
      key:                'mgr:0',
      jobId:              'mgr',
      label:              'Coding Manager',
      state:              'parked',
      waitingOnChildren:  2,
      lastCheckinSummary: 'PR #3801 review in progress',
    });
    const kidA = agentRow({
      key:                'kid-a:0',
      jobId:              'kid-a',
      parentJobId:        'mgr',
      parentTaskIndex:    0,
      depth:              1,
      label:              'Review Worker',
      state:              'working',
      lastCheckinSummary: 'Reviewing diff',
    });
    const kidB = agentRow({
      key:                'kid-b:0',
      jobId:              'kid-b',
      parentJobId:        'mgr',
      parentTaskIndex:    0,
      depth:              1,
      label:              'QA Focus Worker',
      state:              'working',
      lastCheckinSummary: 'Checking blur recovery',
    });

    const milestones = projector.buildMilestones({
      rootThreadId: 'thread-root',
      agents:       [manager, kidA, kidB],
      now:          start + 45_000,
    });

    expect(milestones).toHaveLength(1);
    expect(milestones[0].key).toBe('mgr:0');
    expect(milestones[0].chip).toBe('Waiting · 2 agents');
    expect(milestones[0].subworkers).toHaveLength(2);
    expect(milestones[0].subworkers.map(sw => sw.name)).toEqual(['Review Worker', 'QA Focus Worker']);
  });

  it('inserts milestone entries chronologically by startedAt alongside transcript messages', () => {
    const start = Date.parse('2026-12-13T18:00:00Z');
    const entries = [
      { id: 'u1', sourceId: 'u1', kind: 'card', label: 'Message', level: 'info', createdAt: start - 5_000, message: { id: asMessageId('u1'), kind: 'user', createdAt: start - 5_000, text: 'Go' } },
      { id: 's1', sourceId: 's1', kind: 'card', label: 'Reply', level: 'info', createdAt: start + 5_000, message: { id: asMessageId('s1'), kind: 'sulla', createdAt: start + 5_000, text: 'Done' } },
    ] as any[];

    const projected = projector.project(entries, {
      rootThreadId: 'thread-root',
      agents:       [agentRow({ startedAt: new Date(start).toISOString() })],
      now:          start + 10_000,
    });

    expect(projected.map(e => e.id)).toEqual(['u1', 'milestone:job-1:0', 's1']);
  });
});

describe('ChildJobMilestonePill component (T2-9..T2-11, BI-1, BI-2)', () => {
  const projector = new ChildJobMilestoneProjection();

  it('renders collapsed summary with live ticking countdown, expands timeline, fires Inspect in tray, escapes XSS, and cleans up timers', async() => {
    vi.useFakeTimers();
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const start = Date.UTC(2026, 11, 13, 18, 0, 0);
    vi.setSystemTime(start);

    const maliciousReason = 'CI check <script>alert(1)</script> & "quotes" 🚀 ' + 'z'.repeat(210);
    const [milestone] = projector.buildMilestones({
      rootThreadId: 'thread-root',
      agents:       [agentRow({
        state:       'parked',
        stateReason: 'scheduled wake-up',
        waitReason:  maliciousReason,
        wakeAt:      new Date(start + 3_000).toISOString(),
        startedAt:   new Date(start - 30_000).toISOString(),
      })],
      now: start,
    });

    const trayEvents: CustomEvent[] = [];
    const onTray = (e: Event) => trayEvents.push(e as CustomEvent);
    window.addEventListener('chat:open-status-tray', onTray);

    const wrapper = mount(ChildJobMilestonePill, {
      props: { milestone, rootThreadId: 'thread-root' },
    });

    // Collapsed by default.
    expect(wrapper.find('.mp').classes()).toContain('mp-waiting');
    expect(wrapper.find('.mp-body').exists()).toBe(false);
    expect(wrapper.element.querySelector('script')).toBeNull();
    expect(wrapper.find('.mp-summary').text()).toContain('<script>alert(1)</script>');
    expect(wrapper.find('.mp-countdown').text()).toBe('wakes in 3s');

    // Live countdown ticks down and transitions cleanly to waking now… without negative numbers.
    vi.advanceTimersByTime(1_000);
    await nextTick();
    expect(wrapper.find('.mp-countdown').text()).toBe('wakes in 2s');

    vi.advanceTimersByTime(3_000);
    await nextTick();
    expect(wrapper.find('.mp-countdown').text()).toBe('waking now…');
    expect(wrapper.find('.mp-countdown').text()).not.toContain('-');

    // Click to expand collapsible timeline and click Inspect in tray.
    await wrapper.find('.mp-head').trigger('click');
    expect(wrapper.find('.mp-body').exists()).toBe(true);
    expect(wrapper.findAll('.mp-step').length).toBeGreaterThanOrEqual(2);

    await wrapper.find('.mp-link-btn').trigger('click');
    expect(trayEvents).toHaveLength(1);
    expect(trayEvents[0].detail).toEqual({ threadId: 'thread-root', agentKey: 'job-1:0' });

    // Transition to done stops timer and hides Inspect in tray.
    const [doneMilestone] = projector.buildMilestones({
      rootThreadId: 'thread-root',
      agents:       [agentRow({
        state:              'done',
        startedAt:          new Date(start - 30_000).toISOString(),
        endedAt:            new Date(start + 30_000).toISOString(),
        lastCheckinSummary: 'All checks green',
      })],
      now: start + 30_000,
    });
    await wrapper.setProps({ milestone: doneMilestone });
    expect(wrapper.find('.mp').classes()).toContain('mp-done');
    expect(wrapper.find('.mp-link-btn').exists()).toBe(false);
    expect(clearIntervalSpy).toHaveBeenCalled();

    wrapper.unmount();
    window.removeEventListener('chat:open-status-tray', onTray);
    clearIntervalSpy.mockRestore();
  });

  it('mounts inside Transcript.vue and updates in place even when the parent emits zero assistant prose (T2-9, T2-10)', async() => {
    const controller = new ChatController();
    controller.setBackendThreadId('thread-root');
    controller.appendMessage({
      id:        asMessageId('u-launch'),
      kind:      'user',
      createdAt: Date.parse('2026-12-13T17:59:50Z'),
      text:      'Watch FE CI on cecd3fb.',
    });
    const snapshot = ref({
      version:     1,
      generatedAt: '',
      rows:        [agentRow({
        state:       'parked',
        stateReason: 'scheduled wake-up',
        waitReason:  'FE CI running on cecd3fb',
        wakeAt:      new Date(Date.now() + 90_000).toISOString(),
      })],
    });
    const wrapper = mount(Transcript, {
      props:  { reportingLevel: 'info' },
      global: {
        provide: {
          [ChatControllerKey as symbol]:                controller,
          [AGENT_STATE_CLIENT_KEY as symbol]:           { snapshot },
          [INLINE_BROWSER_SESSION_STORE_KEY as symbol]: new InlineBrowserSessionStore({ invoke: () => Promise.resolve([]), on: () => undefined } as any),
          [CHAT_ACTION_TOAST_KEY as symbol]:            new ChatActionToastController(),
        },
      },
    });
    await nextTick();

    expect(wrapper.findAll('.mp')).toHaveLength(1);
    expect(wrapper.find('.mp-agent').text()).toBe('Coding Manager');
    expect(wrapper.find('.mp-summary').text()).toContain('FE CI running on cecd3fb');

    // Update the same child row to done: still ONE pill updated in place!
    snapshot.value = {
      version:     2,
      generatedAt: '',
      rows:        [agentRow({
        state:              'done',
        endedAt:            new Date().toISOString(),
        lastCheckinSummary: 'All 4 CI checks green',
      })],
    };
    await nextTick();

    expect(wrapper.findAll('.mp')).toHaveLength(1);
    expect(wrapper.find('.mp').classes()).toContain('mp-done');
    expect(wrapper.find('.mp-chip').text()).toBe('Done');
    expect(wrapper.find('.mp-summary').text()).toBe('All 4 CI checks green');

    wrapper.unmount();
    controller.dispose();
  });
});

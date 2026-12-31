// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import AgentLanes from '@pkg/pages/chat/components/sidedock/AgentLanes.vue';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';
import type { AgentStateRow } from '@pkg/shared/agentState/AgentStateSnapshot';

const ipc = vi.hoisted(() => ({ invoke: vi.fn(async(..._args: unknown[]) => ({ success: true })) }));

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: ipc.invoke, on: vi.fn(), removeListener: vi.fn(), send: vi.fn() } }));
vi.mock('electron', () => ({ webUtils: { getPathForFile: () => '' }, ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn(), send: vi.fn() } }));
vi.mock('@pkg/pages/chat/composables/useChatDecisions', async() => {
  const { ref } = await import('vue');
  return { ChatDecisions: { useChatDecisions: () => ({ openCount: ref(0), decisions: ref([]) }) } };
});

const row = (jobId: string, extra: Partial<AgentStateRow> = {}): AgentStateRow => ({
  key: `${ jobId }:0`, jobId, taskIndex: 0, rootThreadId: 'chat', parentJobId: null, parentTaskIndex: null,
  label: jobId, agentId: 'worker', state: 'working', startedAt: null, endedAt: null,
  lastActivityAt: new Date().toISOString(), lastCheckinAt: null, lastCheckinSummary: null,
  canStop: true, canMessage: true, canOpen: false, ...extra,
} as AgentStateRow);

const imac = { id: 'dev-imac', name: 'iMac' };

describe('agent rail for jobs on a paired Mac', () => {
  let wrapper: VueWrapper | undefined;

  beforeEach(() => { ipc.invoke.mockClear() });
  afterEach(() => { wrapper?.unmount(); wrapper = undefined });

  function rail(rows: AgentStateRow[]): VueWrapper {
    wrapper = mount(AgentLanes, {
      global: {
        provide: {
          [ChatControllerKey as symbol]:      { isRunning: ref(false), messages: ref([]) },
          [AGENT_STATE_CLIENT_KEY as symbol]: { snapshot: ref({ version: 1, generatedAt: '', rows }), apply: vi.fn() },
          'chat:activity-context':            { backendThreadId: ref('chat') },
        },
      },
    });
    return wrapper;
  }
  const stopCalls = () => ipc.invoke.mock.calls.filter(call => call[0] === 'agents:stop-job');

  // Story: Jonathon sees which agents run on the iMac and when that link is down
  // Asked: 2026-12-30 · Source: Feature Brief mac-to-mac, mockup frame 5
  // Catches: a remote agent indistinguishable from a local one, or a dropped link that looks healthy
  it('names the iMac on a remote agent and says when its link is down', () => {
    expect(rail([row('here')]).text()).not.toContain('iMac');
    wrapper!.unmount();
    expect(rail([row('there', { device: imac, linkState: 'direct' })]).text()).toContain('iMac');
    expect(wrapper!.text()).not.toMatch(/link down/i);
    wrapper!.unmount();
    expect(rail([row('there', { device: imac, linkState: 'down' })]).text()).toMatch(/link down/i);
  });

  // Story: Jonathon confirms before stopping an agent on the iMac
  // Asked: 2026-12-30 · Source: Feature Brief mac-to-mac, mockup frame 5
  // Catches: one stray click killing a remote job, or a confirmed stop that never reaches it
  it('asks "Stop on iMac?" first and stops only on the second click', async() => {
    rail([row('there', { device: imac, linkState: 'direct' })]);
    const stop = wrapper!.get('button[aria-label="Stop on iMac"]');
    await stop.trigger('click');
    await flushPromises();
    expect(stopCalls()).toHaveLength(0);
    expect(stop.text()).toContain('Stop on iMac?');

    await stop.trigger('click');
    await flushPromises();
    expect(stopCalls()).toEqual([['agents:stop-job', 'there']]);
  });

  // Story: Jonathon sees the receipt that a stop really happened on the iMac
  // Asked: 2026-12-30 · Source: Feature Brief mac-to-mac, mockup frame 5
  // Catches: a stopped remote job with no confirmation of where it stopped, how fast, or partial output
  it('shows the stop receipt on the finished remote agent', () => {
    const text = rail([row('there', {
      device: imac, linkState: 'direct', state: 'stopped', canStop: false,
      endedAt: new Date().toISOString(), stopReceipt: { durationMs: 1400, partial: true },
    })]).text();
    expect(text).toMatch(/Stopped on iMac in 1\.4 s/);
    expect(text).toMatch(/partial/i);
  });
});

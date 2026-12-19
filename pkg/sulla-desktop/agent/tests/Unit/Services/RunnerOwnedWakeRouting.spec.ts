// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: Everything sent to a parked manager (messages, child completions, heartbeats) reaches the ONE runner that owns it
//        and never launches a second copy, so no input is lost and no manager dies with "cannot be resumed twice".
// Asked: 2026-12-16 · Source: Coding Manager brief for epic/manager-double-resume (PR #4022), Jonathon's request via the Product Owner
// Catches: a wake/completion/heartbeat in the park or resume gap being dispatched as a fresh turn, dropped, or delivered twice.

import { tmpdir } from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const queued: any[] = [];
vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../../main/SleepPreventionService', () => ({ acquireChatActivity: () => {}, releaseChatActivity: () => {} }));
vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ isInitialized: () => true, getPrimaryProvider: () => 'anthropic' }),
}));
vi.mock('../../../services/AgentCompletionInbox', async(importOriginal) => ({
  ...(await importOriginal<typeof import('../../../services/AgentCompletionInbox')>()),
  requeueAgentCompletionQuietly: (_channel: string, _thread: string, entry: any) => { queued.push(entry) },
}));

import { DelegatedCompletionHandoff } from '../../../app/Services/DelegatedCompletionHandoff';
import { AgentOrchestratorMessageFormatter } from '../../../services/AgentOrchestratorMessageFormatter';
import { agentJobLifecycle } from '../../../services/AgentJobLifecycleService';
import { BackendGraphWebSocketService } from '../../../services/BackendGraphWebSocketService';
import { GraphRegistry } from '../../../services/GraphRegistry';
import { parkedAgentRehydrator } from '../../../services/ParkedAgentRehydrator';

const CHANNEL = 'sulla-desktop';
const THREAD = 'thread-routing';

/** A runner that has stopped its turn and is in the park/resume gap: owns the thread, no waiter, not mid-turn. */
function ownThreadInGap(): any {
  (agentJobLifecycle as any).claimRunner?.(THREAD);
  const state: any = { metadata: { threadId: THREAD, wsChannel: CHANNEL, delegatedRunActive: false }, messages: [] };
  vi.spyOn(GraphRegistry, 'get').mockReturnValue({ graph: {}, state } as any);
  return state;
}

function service() {
  const instance: any = Object.create(BackendGraphWebSocketService.prototype);
  instance.orchestratorMessageFormatter = new AgentOrchestratorMessageFormatter();
  instance.activeAborts = new Map();
  instance.dispatchedRuns = new Set();
  const injected: any[] = [];
  instance.injectActiveParentInput = vi.fn((_c: string, _t: string, _k: string, message: string, meta: any) => { injected.push({ message, meta }); return true });
  instance.dispatchToAgent = vi.fn(async() => 'accepted');
  instance.completionHandoff = new DelegatedCompletionHandoff(
    { take: () => queued.splice(0), format: (entries: any[]) => `completed: ${ entries.map(e => e.jobId).join(',') }` },
    agentJobLifecycle,
    { firstDelivered: () => undefined, acknowledge: () => undefined } as any,
    (state: any, message: any) => { injected.push({ message, state }) },
    (() => { let n = 0; return () => `msg-${ ++n }` })(),
  );
  return { instance, injected };
}

describe('input for a manager whose runner owns the thread but has no waiter yet', () => {
  // the lifecycle is a process-wide singleton: drop any wake a previous test latched for THREAD
  beforeEach(() => { queued.length = 0; agentJobLifecycle.beginRunnerTurn(THREAD) });
  afterEach(() => { agentJobLifecycle.releaseRunner(THREAD); agentJobLifecycle.beginRunnerTurn(THREAD); vi.restoreAllMocks() });

  // Story 1b/2: an orchestrator message in the gap reaches the runner and no second turn starts
  it('delivers an orchestrator message to the runner and starts no second turn', async() => {
    // risk: the message dispatches a fresh launch (second container) or is dropped
    ownThreadInGap();
    vi.spyOn(parkedAgentRehydrator, 'resolve').mockResolvedValue({ job: { jobId: 'job-1' }, taskIndex: 0, agentId: 'coding-manager' } as any);
    const { instance, injected } = service();

    const woken = await instance.wakeParkedAgent(CHANNEL, THREAD, 'continue', 'coding-manager', { delegatedJobId: 'job-1', delegatedTaskIndex: 0 });

    expect(instance.dispatchToAgent, 'no fresh launch for a runner-owned thread').not.toHaveBeenCalled();
    expect(injected).toHaveLength(1);
    expect(woken).toBe(true);
    // the wake is latched for the runner's next wait: it returns at once
    await expect(agentJobLifecycle.waitForWake(THREAD)).resolves.toBeUndefined();
  });

  // Routing spec: executeReadyTurn must refuse to start a turn for a runner-owned thread
  it('routes a wake for a runner-owned thread to the runner, never into a fresh launch (executeReadyTurn)', async() => {
    // risk: executeReadyTurn proceeds to launch a second agent for the thread
    ownThreadInGap();
    const { instance } = service();
    const launchProbe = vi.spyOn(parkedAgentRehydrator, 'terminalDelegatedTask').mockRejectedValue(new Error('reached fresh-launch path'));

    const receipt = await instance.executeReadyTurn(CHANNEL, 'sulla-desktop', 'continue', THREAD, undefined, 'coding-manager', 'system',
      { source: 'orchestrator_job_message' }).then((r: string) => r, (e: Error) => e.message);

    expect(receipt).not.toBe('reached fresh-launch path');
    expect(launchProbe, 'the fresh-launch path must not run').not.toHaveBeenCalled();
    expect(instance.dispatchToAgent).not.toHaveBeenCalled();
  });

  // Story: a restart-recovery turn must not be injected into a runner that is going down with the app
  it('defers a runtime_restart_recovery turn while the runner claim is still held, injecting nothing', async() => {
    // risk: the recovery prompt lands in the dying runner, is lost with it, and the restarted task never resumes
    const state = ownThreadInGap();
    state.metadata.runtimeInterrupted = true;
    const { instance, injected } = service();
    vi.spyOn(parkedAgentRehydrator, 'terminalDelegatedTask').mockRejectedValue(new Error('reached fresh-launch path'));

    const receipt = await instance.executeReadyTurn(CHANNEL, 'sulla-desktop', 'resume after restart', THREAD, undefined, 'coding-manager', 'system',
      { source: 'runtime_restart_recovery', delegatedJobId: 'job-1', delegatedTaskIndex: 0 }).then((r: string) => r, (e: Error) => e.message);

    expect(receipt).toBe('deferred');
    expect(injected, 'nothing may be injected into the dying runner').toHaveLength(0);
    expect(instance.dispatchToAgent).not.toHaveBeenCalled();
  });

  // Story 2: a heartbeat is deferred, not dropped and not allowed to wake or launch anything
  it('defers a heartbeat for a runner-owned thread instead of launching or waking', async() => {
    // risk: a heartbeat starts a second copy, or wakes the runner (wake bursts)
    ownThreadInGap();
    const { instance } = service();
    vi.spyOn(parkedAgentRehydrator, 'terminalDelegatedTask').mockRejectedValue(new Error('reached fresh-launch path'));

    const receipt = await instance.executeReadyTurn('heartbeat', 'heartbeat', 'beat', THREAD, undefined, undefined, 'system',
      { source: 'heartbeat' }, undefined, undefined, { canDispatch: () => true }).then((r: string) => r, (e: Error) => e.message);

    expect(receipt).toBe('deferred');
    const abort = new AbortController();
    const wait = agentJobLifecycle.waitForWake(THREAD, abort.signal);
    expect(agentJobLifecycle.hasLiveWaiter(THREAD), 'the heartbeat must not have latched a wake').toBe(true);
    abort.abort(); await wait;
  });

  // Story 2: a child completion in the gap is re-queued, handed to the runner and delivered exactly once
  it('hands a child completion in the gap to the runner exactly once and latches its wake', async() => {
    // risk: the completion is lost (manager never learns the child finished) or injected twice
    const state = ownThreadInGap();
    const { instance, injected } = service();
    vi.spyOn(parkedAgentRehydrator, 'terminalDelegatedTask').mockRejectedValue(new Error('reached fresh-launch path'));
    const entry = { jobId: 'child-1', taskIndex: 0, result: 'done' };

    const first = await instance.executeReadyTurn(CHANNEL, 'sulla-desktop', 'child finished', THREAD, undefined, 'coding-manager', 'system',
      { source: 'sub_agent_completion', completionEntries: [entry] }).then((r: string) => r, (e: Error) => e.message);
    const second = await instance.executeReadyTurn(CHANNEL, 'sulla-desktop', 'child finished', THREAD, undefined, 'coding-manager', 'system',
      { source: 'sub_agent_completion', completionEntries: [] }).then((r: string) => r, (e: Error) => e.message);

    expect(first).toBe('accepted');
    expect(injected.filter(item => item.state === state), 'the completion is injected into the runner once').toHaveLength(1);
    expect(queued, 'the completion was consumed, not left to replay').toEqual([]);
    expect(second, 'a later empty hand-off must not replay the consumed completion').toBe('accepted');
    expect(injected.filter(item => item.state === state)).toHaveLength(1);
    await expect(agentJobLifecycle.waitForWake(THREAD)).resolves.toBeUndefined();
  });
});

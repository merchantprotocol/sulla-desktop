// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Acceptance tests for "heartbeats as self-given contracts" (epic/heartbeat-contracts).
// Every heartbeat must say what "done" means and must end: contract met, watched job done,
// owner job ended, chat closed, or time ran out (default 6 h, never more than 24 h).
// Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic brief)

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatHeartbeatServiceProvider } from '@pkg/agent/app/Providers/ChatHeartbeatServiceProvider';
import type { ChatHeartbeatRecord } from '@pkg/agent/app/Repositories/ChatHeartbeatRepository';
import { ChatHeartbeatAdminService } from '@pkg/agent/services/ChatHeartbeatAdminService';
import {
  ChatHeartbeatAuthority, type ChatHeartbeatConfigureInput, type ChatHeartbeatJobState,
  type ChatHeartbeatRoute, type ChatHeartbeatThreadState,
} from '@pkg/agent/services/ChatHeartbeatAuthority';
import { ChatHeartbeatContractError } from '@pkg/agent/services/ChatHeartbeatContractPolicy';
import type { ChatHeartbeatDeliver, ChatHeartbeatJobTarget } from '@pkg/agent/services/ChatHeartbeatScheduler';
import { HeartbeatNoticeBuilder } from '@pkg/agent/services/HeartbeatNoticeBuilder';
import type { AgentJob } from '@pkg/agent/tools/agents/jobRegistry';
import type { ChatHeartbeatStatus } from '@pkg/shared/chatHeartbeat';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';
import { MemoryHeartbeatStore } from '../../Support/MemoryHeartbeatStore';

vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = 1_800_000_000_000;

class Fixture {
  readonly store = new MemoryChatHeartbeatStore();
  readonly deliver = vi.fn<ChatHeartbeatDeliver>(async() => true);
  readonly jobs = new Map<string, ChatHeartbeatJobState>();
  readonly threads = new Map<string, ChatHeartbeatThreadState>();
  readonly legacy: ChatHeartbeatRecord[] = [];
  service: ChatHeartbeatAuthority;

  constructor(private readonly timersFire = true) {
    this.service = this.restart();
  }

  restart(): ChatHeartbeatAuthority {
    this.service = new ChatHeartbeatAuthority(this.store, {
      now: Date.now,
      // Some tests freeze the scheduler to observe read() between a deadline and its timer.
      ...(this.timersFire ? {} : { setTimer: (() => 0) as any, clearTimer: () => undefined }),
      isBusy: () => false, deliver: this.deliver, legacy: async() => this.legacy,
      pendingWait: async() => false, setActive: () => undefined,
      jobState: async(jobId, taskIndex) => this.jobs.get(taskIndex === undefined ? jobId : `${ jobId }#${ taskIndex }`)
        ?? this.jobs.get(jobId) ?? 'missing',
      threadState: async threadId => this.threads.get(threadId) ?? { status: 'unknown' },
    });
    return this.service;
  }

  set(threadId: string, config: ChatHeartbeatConfigureInput, route: ChatHeartbeatRoute = { channel: 'sulla-desktop' }) {
    return this.service.configure(threadId, config, async() => route);
  }

  agent(threadId: string, contract: ChatHeartbeatConfigureInput['contract'], intervalMinutes = 5, target?: ChatHeartbeatJobTarget) {
    return this.set(threadId, { intervalMinutes, setBy: 'agent', contract }, { channel: 'sulla-desktop', target });
  }

  async saved(threadId: string) {
    return (await this.store.all()).find(record => record.threadId === threadId);
  }
}

describe('heartbeat contracts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() });

  describe('1 · a contract is required', () => {
    // Story: an agent can only turn on a heartbeat by saying what must be true for its job to be done
    // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
    // Catches: an agent heartbeat with no stop condition, or the contract silently dropped on save


    it('rejects an agent enable without a contract on the Authority path too', async() => {
      const f = new Fixture();
      await expect(f.set('a', { intervalMinutes: 5, setBy: 'agent' })).rejects.toBeInstanceOf(ChatHeartbeatContractError);
      await expect(f.set('m', { intervalMinutes: 5, setBy: 'manager' })).rejects.toBeInstanceOf(ChatHeartbeatContractError);
      expect(await f.service.read('a')).toMatchObject({ enabled: false });
      expect(await f.service.read('m')).toMatchObject({ enabled: false });
    });
  });

  describe('2 · lifetime caps', () => {
    // Story: a heartbeat runs 6 h by default and can never run longer than 24 h, whoever sets it
    // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
    // Catches: a heartbeat that keeps waking an agent forever, or a non-tool path that skips the cap
    it('defaults to 6 h, accepts 24 h and rejects longer for agents', async() => {
      const f = new Fixture();
      expect(await f.agent('default', { done: 'done' })).toMatchObject({ enabled: true, expiresAt: START + 6 * HOUR });
      expect(await f.agent('day', { done: 'done', maxMinutes: 1440 })).toMatchObject({ enabled: true, expiresAt: START + 24 * HOUR });
      await expect(f.agent('too-long', { done: 'done', maxMinutes: 1441 })).rejects.toThrow(/24 h/);
      expect(await f.service.read('too-long')).toMatchObject({ enabled: false });
    });

    it('caps the cumulative lifetime of renewals at 24 h from the first start', async() => {
      const f = new Fixture();
      await f.agent('renew', { done: 'done', maxMinutes: 1440 });
      vi.setSystemTime(START + 12 * HOUR);
      const before = await f.service.read('renew');
      await expect(f.agent('renew', { done: 'done', maxMinutes: 12 * 60 + 1 })).rejects.toBeInstanceOf(ChatHeartbeatContractError);
      expect(await f.service.read('renew')).toMatchObject({ enabled: true, expiresAt: before.expiresAt, startedAt: START });
      expect(await f.agent('renew', { done: 'done', maxMinutes: 12 * 60 })).toMatchObject({ startedAt: START, expiresAt: START + 24 * HOUR });
    });

    it('gives human-set heartbeats the default contract and never more than 24 h', async() => {
      const f = new Fixture();
      // A caller-supplied expiresAt never extends the window.
      const human = await f.set('h', { intervalMinutes: 5, setBy: 'human', expiresAt: START + 100 * HOUR });
      expect(human).toMatchObject({ enabled: true, expiresAt: START + 6 * HOUR, contract: { done: 'Set by you in this chat', maxMinutes: 360 } });
      // A human-path caller cannot smuggle in a longer contract.
      const long = await f.set('h2', { intervalMinutes: 5, setBy: 'human', contract: { done: 'x', maxMinutes: 10_000 } });
      expect(long.expiresAt).toBeLessThanOrEqual(START + 24 * HOUR);
      // A human renewal can never carry the heartbeat past 24 h from when it was first started.
      vi.setSystemTime(START + 5 * HOUR);
      const renewed = await f.set('h', { intervalMinutes: 10, setBy: 'human' });
      expect(renewed.expiresAt! - renewed.startedAt!).toBeLessThanOrEqual(24 * HOUR);
    });

    it('keeps the first start on a human renewal and clamps it to 24 h in total', async() => {
      const f = new Fixture();
      await f.set('renew-h', { intervalMinutes: 5, setBy: 'human' });
      // Renew every 5 h so it never lapses (each renewal asks for a fresh 6 h).
      for (const hour of [5, 10, 15]) {
        vi.setSystemTime(START + hour * HOUR);
        expect(await f.set('renew-h', { intervalMinutes: 5, setBy: 'human' }))
          .toMatchObject({ enabled: true, startedAt: START, expiresAt: START + (hour + 6) * HOUR });
      }
      vi.setSystemTime(START + 20 * HOUR);
      // A fresh 6 h window would end at 26 h; the lifetime cap holds it at 24 h from the first start.
      expect(await f.set('renew-h', { intervalMinutes: 10, setBy: 'human' }))
        .toMatchObject({ enabled: true, startedAt: START, expiresAt: START + 24 * HOUR });
      vi.setSystemTime(START + 23 * HOUR);
      expect(await f.set('renew-h', { intervalMinutes: 15, setBy: 'human' }))
        .toMatchObject({ enabled: true, startedAt: START, expiresAt: START + 24 * HOUR });
    });

    it('keeps the agent as setter and its contract when the human edits an agent heartbeat', async() => {
      const f = new Fixture();
      await f.agent('edited', { done: 'Migration verified', maxMinutes: 120 });
      expect(await f.set('edited', { intervalMinutes: 15, setBy: 'human' })).toMatchObject({
        enabled: true, intervalMinutes: 15, setBy: 'agent', contract: { done: 'Migration verified' },
        startedAt: START, expiresAt: START + 2 * HOUR,
      });
    });

  });

  describe('3 · expiry', () => {
    // Story: when a heartbeat's time runs out it turns itself off and the agent is told once
    // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
    // Catches: an expired heartbeat that keeps firing, or ends silently with no final notice
    it('turns off at maxDuration with stopReason expired and delivers one final notice', async() => {
      const f = new Fixture();
      await f.agent('exp', { done: 'Release notes posted', maxMinutes: 10 }, 3);
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(await f.service.read('exp')).toMatchObject({ enabled: false, stopReason: 'expired' });
      const finals = f.deliver.mock.calls.filter(call => call[5]?.final === true);
      expect(finals).toHaveLength(1);
      expect(finals[0][1]).toBe('exp');
      expect(finals[0][2]).toContain('Release notes posted');
      const beats = f.deliver.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30 * MINUTE);
      expect(f.deliver).toHaveBeenCalledTimes(beats);
    });

    it('reads a heartbeat past its expiry as off even before the expiry timer runs', async() => {
      const f = new Fixture(false);
      await f.agent('late', { done: 'done', maxMinutes: 10 });
      vi.setSystemTime(START + 11 * MINUTE);
      expect(await f.service.read('late')).toMatchObject({ enabled: false, nextAt: null });
    });
  });

  describe('4 · contract met', () => {
    // Story: a heartbeat ends as soon as its job is done: the agent reports it met, or the watched job ends
    // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
    // Catches: an agent keeps getting woken after its work finished

    it('turns off when the watched job reaches a terminal state', async() => {
      const f = new Fixture();
      f.jobs.set('child-job', 'open');
      await f.agent('watcher', { done: 'child finished', watchJobId: 'child-job' });
      await f.agent('other', { done: 'unrelated' });
      await f.service.resolveWatchedJob('child-job');
      expect(await f.service.read('watcher')).toMatchObject({ enabled: false, stopReason: 'watched_job_resolved' });
      expect(await f.service.read('other')).toMatchObject({ enabled: true });
    });

    it('turns off a watching heartbeat when the provider sees the job finish', async() => {
      let changed: ((before: AgentJob, after: AgentJob) => void | Promise<void>) | undefined;
      const running = { jobId: 'child-job', status: 'running', tasks: [] } as unknown as AgentJob;
      const provider = new ChatHeartbeatServiceProvider({
        jobChanges: { onJobChange: listener => { changed = listener; return () => undefined } },
        jobHeartbeats: new MemoryHeartbeatStore([]), records: new MemoryChatHeartbeatStore(),
        getJob: async() => running, hasRunningChildren: async() => false,
        taskForThread: async() => null, conversationForThread: async() => null,
      });
      await provider.ensureJobLifecycleSubscription();
      await provider.scheduler().configure('watcher', { intervalMinutes: 5, setBy: 'agent', contract: { done: 'child done', watchJobId: 'child-job' } },
        async() => ({ channel: 'sulla-desktop' }));
      await changed?.(running, { ...running, status: 'completed' } as AgentJob);
      expect(await provider.scheduler().read('watcher')).toMatchObject({ enabled: false, stopReason: 'watched_job_resolved' });
    });

    it('turns off before the next beat when the watched job ended without an event', async() => {
      const f = new Fixture();
      f.jobs.set('quiet-job', 'open');
      await f.agent('rechecks', { done: 'quiet job finished', watchJobId: 'quiet-job' }, 5);
      f.jobs.set('quiet-job', 'terminal'); // no resolveWatchedJob call: the job event was missed
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(await f.service.read('rechecks')).toMatchObject({ enabled: false, stopReason: 'watched_job_resolved' });
      expect(f.deliver.mock.calls.filter(call => call[1] === 'rechecks' && call[5]?.final !== true)).toHaveLength(0);
    });

    it('refuses to watch a job that already finished or does not exist', async() => {
      const f = new Fixture();
      f.jobs.set('done-job', 'terminal');
      await expect(f.agent('w1', { done: 'x', watchJobId: 'done-job' })).rejects.toBeInstanceOf(ChatHeartbeatContractError);
      await expect(f.agent('w2', { done: 'x', watchJobId: 'ghost-job' })).rejects.toBeInstanceOf(ChatHeartbeatContractError);
      expect(await f.service.read('w1')).toMatchObject({ enabled: false });
      expect(await f.service.read('w2')).toMatchObject({ enabled: false });
    });
  });

  describe('5 · job-end cleanup and restore', () => {
    // Story: a heartbeat never outlives the job task that owns it, including across an app restart
    // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
    // Catches: orphan heartbeats waking dead job threads, and pre-contract heartbeats that never end
    it('turns off when the owner task ends, with or without a captured target', async() => {
      const f = new Fixture();
      const target = { jobId: 'job-1', taskIndex: 0 };
      await f.agent('owned', { done: 'x' }, 5, target);
      await f.agent('untargeted', { done: 'x' });
      await f.agent('other-job', { done: 'x' }, 5, { jobId: 'job-2', taskIndex: 0 });
      await f.service.settle('owned', target);
      await f.service.settle('untargeted', target);
      await f.service.settle('other-job', target);
      expect(await f.service.read('owned')).toMatchObject({ enabled: false, stopReason: 'owner_job_ended' });
      expect(await f.service.read('untargeted')).toMatchObject({ enabled: false, stopReason: 'owner_job_ended' });
      expect(await f.service.read('other-job')).toMatchObject({ enabled: true });
    });

    it('refuses a heartbeat on a job thread whose task already ended or is unknown', async() => {
      const tasks = new Map<string, any>([
        ['spawn-agent-ended', { jobId: 'ended-job', taskIndex: 0, jobStatus: 'completed', taskStatus: 'completed' }],
      ]);
      const provider = new ChatHeartbeatServiceProvider({
        jobChanges: { onJobChange: () => () => undefined },
        jobHeartbeats: new MemoryHeartbeatStore([]), records: new MemoryChatHeartbeatStore(),
        getJob: async() => undefined, hasRunningChildren: async() => false,
        taskForThread: async threadId => tasks.get(threadId) ?? null, conversationForThread: async() => null,
      });
      for (const threadId of ['spawn-agent-ended', 'spawn-agent-missing']) {
        await expect(provider.scheduler().configure(threadId, { intervalMinutes: 5, setBy: 'agent', contract: { done: 'x' } },
          () => provider.route(threadId, 'sulla-desktop'))).rejects.toBeInstanceOf(ChatHeartbeatContractError);
        expect(await provider.scheduler().read(threadId)).toMatchObject({ enabled: false });
      }
    });

    it('on restore turns off heartbeats whose job ended and gives legacy ones 6 h from now in one revision', async() => {
      const f = new Fixture();
      const base = {
        enabled: true, intervalMinutes: 5, message: 'Check work.', nextAt: START + 5 * MINUTE, pending: false,
        startedAt: START - 3 * HOUR, expiresAt: null, setBy: 'agent' as const, revision: 1, actor: 'agent' as const,
        changedAt: START - 3 * HOUR, channel: 'sulla-desktop',
      };
      f.legacy.push(
        { ...base, threadId: 'legacy-chat' } as ChatHeartbeatRecord,
        { ...base, threadId: 'ended-task', target: { jobId: 'ended-job', taskIndex: 0 }, contract: { done: 'x', maxMinutes: 360 }, expiresAt: START + HOUR } as ChatHeartbeatRecord,
        { ...base, threadId: 'missing-task', target: { jobId: 'gone-job', taskIndex: 0 }, contract: { done: 'x', maxMinutes: 360 }, expiresAt: START + HOUR } as ChatHeartbeatRecord,
        { ...base, threadId: 'closed-chat', contract: { done: 'x', maxMinutes: 360 }, expiresAt: START + HOUR } as ChatHeartbeatRecord,
        { ...base, threadId: 'live-task', target: { jobId: 'live-job', taskIndex: 0 }, contract: { done: 'x', maxMinutes: 360 }, expiresAt: START + HOUR } as ChatHeartbeatRecord,
      );
      f.jobs.set('ended-job', 'terminal');
      f.jobs.set('live-job', 'open');
      f.threads.set('closed-chat', { status: 'closed' });
      f.threads.set('legacy-chat', { status: 'open' });
      f.restart();
      await f.service.hydrate();

      const legacy = await f.service.read('legacy-chat');
      expect(legacy).toMatchObject({ enabled: true, expiresAt: START + 6 * HOUR, contract: { maxMinutes: 360, legacy: true } });
      // legacy rows are imported at revision 1; migration adds exactly one bump.
      expect((await f.saved('legacy-chat'))?.revision).toBe(2);
      expect(await f.service.read('ended-task')).toMatchObject({ enabled: false, stopReason: 'owner_job_ended' });
      expect(await f.service.read('missing-task')).toMatchObject({ enabled: false, stopReason: 'owner_job_ended' });
      expect(await f.service.read('closed-chat')).toMatchObject({ enabled: false, stopReason: 'chat_closed' });
      expect(await f.service.read('live-task')).toMatchObject({ enabled: true });

      // Restoring again never pushes the legacy expiry out.
      vi.clearAllTimers();
      vi.setSystemTime(START + HOUR);
      f.restart();
      expect(await f.service.read('legacy-chat')).toMatchObject({ enabled: true, expiresAt: START + 6 * HOUR });
    });
  });

  describe('6 · chat close cleanup', () => {
    // Story: closing, archiving or deleting a chat ends its heartbeat
    // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
    // Catches: a deleted or archived chat that keeps getting heartbeat wakes
    it('clears the heartbeat of a closed conversation with chat_closed', async() => {
      const provider = new ChatHeartbeatServiceProvider({
        jobChanges: { onJobChange: () => () => undefined },
        jobHeartbeats: new MemoryHeartbeatStore([]), records: new MemoryChatHeartbeatStore(),
        getJob: async() => undefined, hasRunningChildren: async() => false,
        taskForThread: async() => null, conversationForThread: async() => null,
      });
      const set = (threadId: string) => provider.scheduler().configure(threadId, { intervalMinutes: 5, setBy: 'human' },
        async() => ({ channel: 'sulla-desktop' }));
      await set('closed-chat');
      await set('open-chat');
      await provider.conversationClosed(['closed-chat', null, undefined, '']);
      expect(await provider.scheduler().read('closed-chat')).toMatchObject({ enabled: false, stopReason: 'chat_closed' });
      expect(await provider.scheduler().read('open-chat')).toMatchObject({ enabled: true });
    });
  });

  describe('7 · beat text', () => {
    // Story: every heartbeat wake tells the agent its contract and how much time is left
    // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
    // Catches: the agent can't see what "done" means or when the heartbeat ends
    it('includes the contract and the time left in each beat', async() => {
      const f = new Fixture();
      f.service = new ChatHeartbeatAuthority(f.store, {
        now: Date.now, isBusy: () => false, deliver: f.deliver, legacy: async() => [],
        pendingWait: async() => false, setActive: () => undefined,
      }, new HeartbeatNoticeBuilder('UTC'));
      await f.agent('beat', { done: 'All 3 sub-PRs merged into the epic', maxMinutes: 120 }, 5);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      const messages = f.deliver.mock.calls.map(call => call[2]);
      expect(messages).toHaveLength(2);
      expect(messages[0]).toContain('All 3 sub-PRs merged into the epic');
      expect(messages[0]).toContain('1h 55m left');
      expect(messages[1]).toContain('1h 50m left');
    });
  });

  describe('8 · Live Agents list and turn-off', () => {
    // Story: Jonathon can see every running heartbeat in Live Agents and turn one off with one click
    // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
    // Catches: a running heartbeat missing from the list, or Turn off leaving it running
    it('lists every running heartbeat with its contract and window, and turns one off', async() => {
      const f = new Fixture(false);
      const admin = new ChatHeartbeatAdminService(f.service, { labelFor: async threadId => threadId === 'chat-1' ? 'Release chat' : null });
      await f.agent('job-thread', { done: 'Tests green', maxMinutes: 60 }, 5, { jobId: 'job-1', taskIndex: 0 });
      vi.setSystemTime(START + MINUTE);
      await f.set('chat-1', { intervalMinutes: 10, setBy: 'human' });
      await f.agent('short', { done: 'soon', maxMinutes: 2 });
      vi.setSystemTime(START + 5 * MINUTE); // "short" is past its expiry; its timer is frozen.

      const views = await admin.listActive();
      expect(views.map(view => view.threadId).sort()).toEqual(['chat-1', 'job-thread']);
      expect(views.find(view => view.threadId === 'job-thread')).toMatchObject({
        contract: { done: 'Tests green', maxMinutes: 60 }, intervalMinutes: 5, startedAt: START,
        expiresAt: START + HOUR, ownerJobId: 'job-1', ownerTaskIndex: 0, setBy: 'agent',
      });
      expect(views.find(view => view.threadId === 'chat-1')).toMatchObject({
        label: 'Release chat', contract: { done: 'Set by you in this chat' }, intervalMinutes: 10,
        startedAt: START + MINUTE, expiresAt: START + MINUTE + 6 * HOUR, setBy: 'human',
      });

      const changes: ChatHeartbeatStatus[] = [];
      const unsubscribe = admin.onChange(status => changes.push(status));
      await admin.turnOff('chat-1');
      unsubscribe();
      expect(await f.service.read('chat-1')).toMatchObject({ enabled: false, stopReason: 'turned_off_live_agents' });
      expect(changes.some(status => status.threadId === 'chat-1' && !status.enabled)).toBe(true);
      expect((await admin.listActive()).map(view => view.threadId)).toEqual(['job-thread']);
    });

    it('signals a list change on visible changes only, not on each beat', async() => {
      const f = new Fixture();
      const admin = new ChatHeartbeatAdminService(f.service, { labelFor: async() => null });
      const changes: ChatHeartbeatStatus[] = [];
      const unsubscribe = admin.onChange(status => changes.push(status));
      await f.agent('beating', { done: 'done' }, 5);
      expect(changes.filter(status => status.threadId === 'beating' && status.enabled)).not.toHaveLength(0);
      changes.length = 0;
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(f.deliver.mock.calls.some(call => call[1] === 'beating')).toBe(true);
      expect(changes).toHaveLength(0);
      await admin.turnOff('beating');
      expect(changes.some(status => status.threadId === 'beating' && !status.enabled)).toBe(true);
      unsubscribe();
    });
  });
});

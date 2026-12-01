// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref, shallowRef } from 'vue';

import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { AgentTaskStatusTracker } from '@pkg/pages/chat/services/agentTask/AgentTaskStatusTracker';
import { AgentTaskTab } from '@pkg/pages/chat/services/agentTask/AgentTaskTab';
import { AgentTaskTabContext, type AgentTaskTabMetadata } from '@pkg/pages/chat/services/agentTask/AgentTaskTabContext';
import { AgentTaskTranscriptSource } from '@pkg/pages/chat/services/agentTask/AgentTaskTranscriptSource';
import { PersonaAdapter } from '@pkg/pages/chat/services/PersonaAdapter';
import type { AgentRowState, AgentStateRow, AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';

const { ipcInvoke } = vi.hoisted(() => ({ ipcInvoke: vi.fn() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: ipcInvoke, send: vi.fn(), sendSync: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));
vi.mock('electron', () => {
  const ipcRenderer = { invoke: ipcInvoke, send: vi.fn(), on: vi.fn(), removeListener: vi.fn() };
  return { ipcRenderer, default: { ipcRenderer } };
});
vi.mock('@pkg/utils/logging', () => ({
  default: new Proxy({}, { get: () => ({ log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), stream: { write: vi.fn() } }) }),
}));
vi.mock('@pkg/agent/services/SullaLogger', () => ({ SullaLogger: { topic: () => ({ log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } }));

/** What Electron rejects with when the main process has no handler for a channel (the epic has no log reader yet). */
const NO_LOG_READER = new Error("Error invoking remote method 'agents:task-transcript': Error: No handler registered for 'agents:task-transcript'");
const ENDED_AT = new Date(Date.UTC(2026, 10, 30, 16, 40, 0)).toISOString();

/** One sub-agent tab wired exactly as PersonaAdapter wires it, against a main process without `agents:task-transcript`. */
class LiveStateFixture {
  readonly controller = new ChatController();
  readonly calls: { channel: string; args: unknown[] }[] = [];
  readonly snapshot = shallowRef<AgentStateSnapshot>({ version: 0, generatedAt: '', rows: [] });
  readonly metadata = shallowRef<AgentTaskTabMetadata | undefined>({ jobId: 'job-1', taskIndex: 0, threadId: 'thread-child', status: 'running', finishedAt: null, readOnly: false, finishNote: null });
  ticks: (() => void)[] = [];
  /** Steers resolve only when the test says so, to hold a send in flight. */
  steerReplies: ((value: unknown) => void)[] = [];
  holdSteers = false;
  private version = 0;

  readonly invoke = async(channel: string, ...args: unknown[]): Promise<unknown> => {
    this.calls.push({ channel, args });
    if (channel === 'agents:task-transcript' || channel === 'agents:task-transcript-payload') throw NO_LOG_READER;
    if (channel === 'agents:message-job') return this.holdSteers ? new Promise(resolve => this.steerReplies.push(resolve)) : { ok: true };
    return undefined;
  };

  tab(): AgentTaskTab {
    const context = new AgentTaskTabContext('tab-1', () => this.metadata.value);
    const source = new AgentTaskTranscriptSource(this.invoke);
    const tracker = new AgentTaskStatusTracker(source, task => context.publish(task), tick => {
      this.ticks.push(tick);
      return () => { this.ticks = this.ticks.filter(item => item !== tick) };
    });
    const tab = new AgentTaskTab(context, this.controller, this.invoke, source, tracker);
    tab.followState(this.snapshot);
    return tab;
  }

  wire(tab: AgentTaskTab): { sendHandler: ReturnType<typeof vi.fn>; injectHandler: ReturnType<typeof vi.fn> } {
    const sendHandler = vi.fn();
    const injectHandler = vi.fn();
    this.controller.setSendHandler(sendHandler);
    this.controller.setInjectHandler(injectHandler);
    this.controller.setSteerOnlySend({ owns: () => tab.ownsSends, steer: (text, attachmentCount) => tab.composer.steer(text, attachmentCount) });
    return { sendHandler, injectHandler };
  }

  /** The main process pushes a new agent-state snapshot with this task's row in `state`. */
  push(state: AgentRowState, endedAt: string | null = null): void {
    const row = {
      key: 'job-1:0', jobId: 'job-1', taskIndex: 0, parentJobId: null, parentTaskIndex: null, rootThreadId: 'thread-root',
      threadId: 'thread-child', depth: 1, agentId: 'opus-worker', label: 'Fix', visibility: 'hidden', state, stateReason: null,
      killedByHuman: false, waitingOnChildren: 0, startedAt: null, endedAt, lastActivityAt: '', lastCheckinAt: null,
      lastCheckinSummary: null, canMessage: state === 'working', canStop: state === 'working', canOpen: true,
    } as AgentStateRow;
    this.snapshot.value = { version: ++this.version, generatedAt: '', rows: [row] };
  }

  steers(): unknown[][] { return this.calls.filter(call => call.channel === 'agents:message-job').map(call => call.args) }
  notices(): string[] { return this.controller.messages.value.filter(message => message.kind === 'notice').map(message => (message as { text: string }).text) }
}

const finishNoteAt = (iso: string, status: string): string =>
  `This agent finished ${ status } at ${ new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) }`;

describe('sub-agent tab follows the run to its end without the agent-log reader', () => {
  it('turns read-only with the finish note and writes status, time and note back to the tab when the run ends while open', async() => {
    // risk: permissions — a finished agent cannot be messaged, even from a tab opened while it ran.
    const fixture = new LiveStateFixture();
    const tab = fixture.tab();
    fixture.wire(tab);
    await tab.open('job-1#0', 'thread-child');
    fixture.push('working');
    await nextTick();
    expect(tab.context.readOnly.value).toBe(false);
    expect(tab.context.settled.value).toBeNull();

    fixture.push('done', ENDED_AT);
    await nextTick();
    const note = finishNoteAt(ENDED_AT, 'completed');
    expect(tab.context.readOnly.value).toBe(true);
    expect(tab.context.finishNote.value).toBe(note);
    // #3183's tab fields catch up, so the tab strip and a reopen after restart say the same.
    expect(tab.context.settled.value).toEqual({ status: 'completed', finishedAt: ENDED_AT, readOnly: true, finishNote: note });
    fixture.metadata.value = { ...fixture.metadata.value, ...tab.context.settled.value! };
    expect(tab.context.settled.value).toBeNull();

    fixture.controller.send('too late');
    await vi.waitFor(() => expect(fixture.notices()).toContain('This agent has finished; messages can no longer reach it.'));
    expect(fixture.steers()).toEqual([]);
  });

  it('never reopens the composer from a later live row, and never decides on a lost or quiet guess', async() => {
    // risk: permissions — a lagging snapshot must not let a finished task take messages again.
    const fixture = new LiveStateFixture();
    const tab = fixture.tab();
    await tab.open('job-1#0', 'thread-child');
    fixture.push('lost');
    await nextTick();
    fixture.push('quiet');
    await nextTick();
    expect(tab.context.readOnly.value).toBe(false);

    fixture.push('stopped', ENDED_AT);
    await nextTick();
    fixture.push('working');
    await nextTick();
    expect(tab.context.readOnly.value).toBe(true);
    expect(tab.context.finishNote.value).toBe(finishNoteAt(ENDED_AT, 'stopped'));
  });

  it('opens read-only with a note from the opener status when the task had already ended', () => {
    // risk: permissions — #3183's durable status alone must keep the composer away.
    const fixture = new LiveStateFixture();
    fixture.metadata.value = { jobId: 'job-1', taskIndex: 0, threadId: 'thread-child', status: 'failed', finishedAt: null, readOnly: true, finishNote: null };
    const tab = fixture.tab();
    expect(tab.context.readOnly.value).toBe(true);
    expect(tab.context.finishNote.value).toBe('This agent finished failed');
  });
});

describe('sub-agent tab without the agent-log reader fails soft', () => {
  it('shows one notice, never retries the read, and still steers the running task', async() => {
    // risk: availability — a missing main-process handler must not crash, loop, or block steering.
    const fixture = new LiveStateFixture();
    const tab = fixture.tab();
    const { sendHandler, injectHandler } = fixture.wire(tab);
    expect(await tab.open('job-1#0', 'thread-child')).toBeNull();
    await tab.open('job-1#0', 'thread-child');

    expect(fixture.notices()).toEqual([AgentTaskTab.unreadableNotice]);
    expect(fixture.ticks).toHaveLength(0);
    expect(fixture.controller.messages.value.some(message => JSON.stringify(message).includes('No handler registered'))).toBe(false);
    expect(tab.absorbLive({ id: 'live-1' as never, kind: 'sulla', text: 'On it.', createdAt: 1 })).toBe(false);

    fixture.controller.send('check the logout path');
    await vi.waitFor(() => expect(fixture.steers()).toEqual([['job-1', 0, 'check the logout path']]));
    expect(sendHandler).not.toHaveBeenCalled();
    expect(injectHandler).not.toHaveBeenCalled();
  });

  it('falls back to the saved conversation through PersonaAdapter, then steers from the composer', async() => {
    // risk: data accuracy — without the log reader the tab still shows its saved history once, with one notice.
    ipcInvoke.mockImplementation(async(channel: string) => {
      if (channel === 'agents:task-transcript') throw NO_LOG_READER;
      if (channel === 'agent-tab:ready') {
        return { messages: [
          { id: 'saved-1', role: 'user', content: 'Fix the login bug', timestamp: 1_000 },
          { id: 'saved-2', role: 'assistant', content: 'Looking at the session code.', timestamp: 2_000 },
        ] };
      }
      if (channel === 'agents:message-job') return { ok: true };
      return undefined;
    });
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() });
    vi.stubGlobal('CustomEvent', class { constructor(readonly type: string, readonly init?: unknown) {} });
    const controller = new ChatController();
    const ci = {
      messages: ref([]), messagesRevision: ref(0), graphRunning: ref(false), threadId: ref('thread-child'),
      hasMessages: ref(false), showContinueButton: ref(false), dispose: vi.fn(),
      // The normal chat path: a sub-agent tab must never reach these.
      send: vi.fn(), injectMessage: vi.fn(), query: vi.fn(), newChat: vi.fn(), stop: vi.fn(), continueRun: vi.fn(), cancelHumanSends: vi.fn(),
      onHumanSendReceipt: () => () => {},
      onSpeakDispatch: () => () => {}, totalTokensUsed: ref(0), totalPromptTokens: ref(0), totalCompletionTokens: ref(0),
      totalInputCost: ref(0), totalOutputCost: ref(0), totalCost: ref(0), responseCount: ref(0),
      averageResponseTime: ref(0), tokensPerSecond: ref(0),
    };
    const adapter = new PersonaAdapter(controller, {
      tabId: 'tab-1', agentTabContractId: 'job-1#0', agentTabThreadId: 'thread-child',
      agentChat: () => ({ jobId: 'job-1', taskIndex: 0, status: 'running', finishedAt: null, readOnly: false, finishNote: null }),
    }, ci as never);
    try {
      await vi.waitFor(() => expect(controller.messages.value.map(message => message.kind)).toEqual(['notice', 'user', 'sulla']));
      const channels = ipcInvoke.mock.calls.map(([channel]) => channel);
      expect(channels.filter(channel => channel === 'agents:task-transcript')).toHaveLength(1);
      expect(controller.messages.value.filter(message => message.kind === 'notice').map(message => (message as { text: string }).text))
        .toEqual([AgentTaskTab.unreadableNotice]);

      controller.send('also cover logout');
      await vi.waitFor(() => expect(ipcInvoke).toHaveBeenCalledWith('agents:message-job', 'job-1', 0, 'also cover logout'));
      expect(ci.send).not.toHaveBeenCalled();
      expect(ci.injectMessage).not.toHaveBeenCalled();
      expect(ci.query).not.toHaveBeenCalled();
    } finally {
      adapter.dispose();
      controller.dispose();
      vi.unstubAllGlobals();
    }
  });
});

describe('sub-agent tab sends race safely', () => {
  afterEach(() => { ipcInvoke.mockReset() });

  it('steers two back-to-back sends, both while one is still in flight, and never the normal path', async() => {
    // risk: irreversible side effects — a quick second send must not slip into the queue or a new run.
    const fixture = new LiveStateFixture();
    const tab = fixture.tab();
    const { sendHandler, injectHandler } = fixture.wire(tab);
    fixture.holdSteers = true;
    fixture.controller.send('first');
    fixture.controller.send('second');
    fixture.controller.runState.value = { phase: 'thinking', since: Date.now() } as never;
    fixture.controller.send('third');
    await vi.waitFor(() => expect(fixture.steers()).toHaveLength(3));
    fixture.steerReplies.forEach(reply => reply({ ok: true }));

    expect(fixture.steers()).toEqual([['job-1', 0, 'first'], ['job-1', 0, 'second'], ['job-1', 0, 'third']]);
    expect(sendHandler).not.toHaveBeenCalled();
    expect(injectHandler).not.toHaveBeenCalled();
    expect(fixture.controller.queue.value).toHaveLength(0);
  });

  it('refuses every send while the task is unknown with one notice, then steers once it resolves', async() => {
    // risk: irreversible side effects — sends raced ahead of the identity never start a run or queue.
    const fixture = new LiveStateFixture();
    fixture.metadata.value = undefined;
    const tab = fixture.tab();
    const { sendHandler, injectHandler } = fixture.wire(tab);
    fixture.controller.send('one');
    fixture.controller.send('two');
    await vi.waitFor(() => expect(fixture.notices()).toHaveLength(1));
    await Promise.resolve();
    expect(fixture.notices()).toHaveLength(1);
    expect(fixture.steers()).toEqual([]);
    expect(fixture.controller.queue.value).toHaveLength(0);

    fixture.metadata.value = { jobId: 'job-1', taskIndex: 0, threadId: 'thread-child', readOnly: false, finishNote: null };
    fixture.controller.send('three');
    await vi.waitFor(() => expect(fixture.steers()).toEqual([['job-1', 0, 'three']]));
    expect(sendHandler).not.toHaveBeenCalled();
    expect(injectHandler).not.toHaveBeenCalled();
  });

  it('refuses a send that arrives after the run ended mid-flight, without touching the normal path', async() => {
    // risk: permissions — a status change between two sends must stop the second one.
    const fixture = new LiveStateFixture();
    const tab = fixture.tab();
    const { sendHandler, injectHandler } = fixture.wire(tab);
    fixture.holdSteers = true;
    fixture.controller.send('before the end');
    fixture.push('done', ENDED_AT);
    await nextTick();
    fixture.controller.send('after the end');
    await vi.waitFor(() => expect(fixture.notices()).toContain('This agent has finished; messages can no longer reach it.'));
    fixture.steerReplies.forEach(reply => reply({ ok: true }));

    expect(fixture.steers()).toEqual([['job-1', 0, 'before the end']]);
    expect(sendHandler).not.toHaveBeenCalled();
    expect(injectHandler).not.toHaveBeenCalled();
  });
});

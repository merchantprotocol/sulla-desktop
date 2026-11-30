// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { shallowRef } from 'vue';

import { DetailedTraceProjection } from '@pkg/pages/chat/components/transcript/DetailedTraceProjection';
import { TranscriptReporting } from '@pkg/pages/chat/components/transcript/toolGroups';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import type { Message, ToolMessage } from '@pkg/pages/chat/models/Message';
import { AgentTaskTab } from '@pkg/pages/chat/services/agentTask/AgentTaskTab';
import { AgentTaskStatusTracker } from '@pkg/pages/chat/services/agentTask/AgentTaskStatusTracker';
import { AgentTaskTabContext, type AgentTaskTabMetadata } from '@pkg/pages/chat/services/agentTask/AgentTaskTabContext';
import { AgentTaskTranscriptSource } from '@pkg/pages/chat/services/agentTask/AgentTaskTranscriptSource';
import type { AgentTaskTranscriptEntry, AgentTaskTranscriptPage } from '@pkg/pages/chat/services/agentTask/AgentTaskTranscriptTypes';
import { ToolPayloadRepository } from '@pkg/pages/chat/services/ToolPayloadRepository';
import { asMessageId } from '@pkg/pages/chat/types/chat';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(), send: vi.fn(), sendSync: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));

const REDACTED_ARGS = '{"command":"curl -H \\"Authorization: Bearer [REDACTED]\\" https://api.example.test"}';

const at = (second: number): number => Date.UTC(2026, 10, 29, 12, 0, second);
const entry = (id: string, kind: AgentTaskTranscriptEntry['kind'], second: number, extra: Partial<AgentTaskTranscriptEntry> = {}): AgentTaskTranscriptEntry =>
  ({ id, kind, ts: new Date(at(second)).toISOString(), ...extra });
const running = { status: 'running' as const, live: true, finishedAt: null };

const fullPage: AgentTaskTranscriptEntry[] = [
  entry('e1', 'brief', 1, { text: 'Fix the login bug' }),
  entry('e2', 'thinking', 2, { text: 'Reading the auth module first' }),
  entry('e3', 'assistant', 3, { text: 'Looking at the session code.' }),
  entry('e4', 'tool', 4, { tool: { callId: 'call-1', name: 'exec', argsPreview: REDACTED_ARGS, resultPreview: 'ok (truncated)', status: 'ok', durationMs: 2400, hasMore: true } }),
  entry('e5', 'tool', 5, { tool: { callId: 'call-2', name: 'read_file', argsPreview: '{"path":"a.ts"}', resultPreview: 'ENOENT', status: 'error', durationMs: 120, hasMore: false } }),
  entry('e6', 'checkin', 6, { text: 'Branch created, writing the fix' }),
  entry('e7', 'steer', 7, { text: 'Also cover the logout path' }),
  entry('e8', 'result', 8, { text: 'Fixed login and logout; PR opened.' }),
];

class Fixture {
  readonly controller = new ChatController();
  readonly calls: { channel: string; args: unknown[] }[] = [];
  pages: Record<string, AgentTaskTranscriptPage> = {};
  payload = { args: REDACTED_ARGS, result: 'full output [REDACTED]' };
  steerResult: unknown = { ok: true };
  metadata: AgentTaskTabMetadata = { jobId: 'job-1', taskIndex: 0, threadId: 'thread-child', readOnly: false, finishNote: null };

  readonly invoke = async(channel: string, ...args: unknown[]): Promise<unknown> => {
    this.calls.push({ channel, args });
    if (channel === 'agents:task-transcript') return this.pages[(args[0] as { before?: string }).before ?? 'newest'];
    if (channel === 'agents:task-transcript-payload') return this.payload;
    if (channel === 'agents:message-job') return this.steerResult;
    return undefined;
  };

  page(entries: AgentTaskTranscriptEntry[], olderCursor: string | null = null, extra: Partial<AgentTaskTranscriptPage> = {}): AgentTaskTranscriptPage {
    return {
      task: { jobId: 'job-1', taskIndex: 0, threadId: 'thread-child', agentId: 'opus-worker', label: 'Fix', status: 'completed', live: false, finishedAt: null, parentJobId: null, parentTaskIndex: null },
      entries, olderCursor, notices: [], ...extra,
    };
  }

  ticks: (() => void)[] = [];

  tab(lookup: () => AgentTaskTabMetadata | null | undefined = () => this.metadata): AgentTaskTab {
    const context = new AgentTaskTabContext('tab-1', lookup);
    const source = new AgentTaskTranscriptSource(this.invoke);
    // The status tracker's timer is driven by hand: each `tick()` is one 10 s interval.
    const tracker = new AgentTaskStatusTracker(source, task => { context.task.value = task }, tick => {
      this.ticks.push(tick);
      return () => { this.ticks = this.ticks.filter(item => item !== tick) };
    });
    return new AgentTaskTab(context, this.controller, this.invoke, source, tracker);
  }

  /** Wires the controller exactly as PersonaAdapter does, with spies on the normal send and inject paths. */
  wire(tab: AgentTaskTab): { sendHandler: ReturnType<typeof vi.fn>; injectHandler: ReturnType<typeof vi.fn> } {
    const sendHandler = vi.fn();
    const injectHandler = vi.fn();
    this.controller.setSendHandler(sendHandler);
    this.controller.setInjectHandler(injectHandler);
    this.controller.setSteerOnlySend({ owns: () => tab.ownsSends, steer: (text, attachmentCount) => tab.composer.steer(text, attachmentCount) });
    return { sendHandler, injectHandler };
  }

  steers(): unknown[][] { return this.channels('agents:message-job').map(call => call.args) }
  notices(): string[] { return this.controller.messages.value.filter(message => message.kind === 'notice').map(message => (message as { text: string }).text) }

  channels(name: string) { return this.calls.filter(call => call.channel === name) }
  ids(): string[] { return this.controller.messages.value.map(message => String(message.id)) }
}

describe('sub-agent tab transcript hydration', () => {
  it('maps every logged entry kind to the native typed message a human-started tab holds', async() => {
    // risk: data accuracy — each kind must land as the message type Brief/Standard/Detailed already project.
    const fixture = new Fixture();
    fixture.pages.newest = fixture.page(fullPage);
    await fixture.tab().open();

    const messages = fixture.controller.messages.value;
    expect(messages.map(message => message.kind)).toEqual(['user', 'thinking', 'sulla', 'tool', 'tool', 'sulla', 'user', 'sulla']);
    expect(messages[0]).toMatchObject({ kind: 'user', text: 'Fix the login bug' });
    expect(messages[1]).toMatchObject({ kind: 'thinking', thoughts: ['Reading the auth module first'], completed: true });
    expect(messages[2]).toMatchObject({ kind: 'sulla', replyDisposition: 'interim' });
    expect(messages[5]).toMatchObject({ kind: 'sulla', text: 'Branch created, writing the fix', replyDisposition: 'interim' });
    expect(messages[6]).toMatchObject({ kind: 'user', text: 'Also cover the logout path' });
    expect(messages[7]).toMatchObject({ kind: 'sulla', text: 'Fixed login and logout; PR opened.', replyDisposition: 'final' });
    const okTool = messages[3] as ToolMessage;
    expect(okTool).toMatchObject({ recordedToolName: 'exec', status: 'ok', input: REDACTED_ARGS, output: 'ok (truncated)', meta: '2.4s' });
    expect(okTool.toolPayloadRef).toMatchObject({ toolRunId: 'call-1', agentTask: { jobId: 'job-1', taskIndex: 0, entryId: 'e4', hasMore: true } });
    expect(messages[4]).toMatchObject({ kind: 'tool', status: 'error', error: 'ENOENT', meta: '120ms' });
    expect((messages[4] as ToolMessage).output).toBeUndefined();
    // Viewing reads only; it never sends anything that could change the job.
    expect(fixture.calls.map(call => call.channel)).toEqual(['agents:task-transcript']);
  });

  it('Brief shows the brief and the outcome; Standard adds check-ins; Detailed rows carry tool, status, duration and the full payload', async() => {
    // risk: data accuracy — the three filters must behave exactly as in a native tab.
    const fixture = new Fixture();
    fixture.pages.newest = fixture.page(fullPage);
    await fixture.tab().open();
    const messages = fixture.controller.messages.value;
    const reporting = new TranscriptReporting();

    const brief = reporting.entries(messages, 'fatal').filter(item => item.kind === 'card').map(item => item.sourceId);
    expect(brief).toEqual(['agent-task:e1', 'agent-task:e7', 'agent-task:e8']);
    const standard = reporting.entries(messages, 'info').filter(item => item.kind === 'card').map(item => item.sourceId);
    expect(standard).toEqual(['agent-task:e1', 'agent-task:e3', 'agent-task:e6', 'agent-task:e7', 'agent-task:e8']);

    const ipc = { invoke: vi.fn(async(channel: string, ...args: unknown[]) => fixture.invoke(channel, ...args)) };
    const projection = new DetailedTraceProjection(undefined, undefined, undefined, new ToolPayloadRepository(ipc as never));
    const rows = projection.projectRows(messages, reporting.standardEntries(messages, 'debug')).filter(row => row.kind === 'tool');
    expect(rows.map(row => [row.target, row.status, row.durationLabel])).toEqual([['exec', 'ok', '2.4s'], ['read_file', 'failed', '120ms']]);
    const full = await rows[0].payload!.load!() as { input: string; output: string };
    expect(full).toMatchObject({ input: REDACTED_ARGS, output: 'full output [REDACTED]' });
    expect(ipc.invoke).toHaveBeenCalledWith('agents:task-transcript-payload', { jobId: 'job-1', taskIndex: 0, threadId: 'thread-child', entryId: 'e4' });
    // risk: redaction — a sub-agent step never falls back to the unredacted chat payload store.
    expect(ipc.invoke).not.toHaveBeenCalledWith('chat-messages:tool-payload', expect.anything());
  });

  it('keeps redacted previews exactly as the log returned them', async() => {
    // risk: secrets — the renderer must not reconstruct or reformat redacted values.
    const fixture = new Fixture();
    fixture.pages.newest = fixture.page([entry('t1', 'tool', 1, { tool: { callId: 'c', name: 'exec', argsPreview: 'token=[REDACTED]', resultPreview: 'Bearer [REDACTED]', status: 'ok', durationMs: null, hasMore: false } })]);
    await fixture.tab().open();
    const tool = fixture.controller.messages.value[0] as ToolMessage;
    expect([tool.input, tool.output]).toEqual(['token=[REDACTED]', 'Bearer [REDACTED]']);
    expect(tool.meta).toBeUndefined();
  });

  it('shows log notices as one line and the last words as the outcome of a finished task without a result', async() => {
    // risk: data accuracy — cut or missing logs must say so; Brief must not go blank.
    const fixture = new Fixture();
    fixture.pages.newest = fixture.page([entry('a', 'brief', 1, { text: 'Do it' }), entry('b', 'assistant', 2, { text: 'Stopped halfway.' })], null, {
      notices: [{ kind: 'partial-log', text: 'Job record expired: check-ins and result are not available' }, { kind: 'truncated', text: 'Older steps were cut' }],
    });
    await fixture.tab().open();
    const notices = fixture.controller.messages.value.filter(message => message.kind === 'notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ text: 'Job record expired: check-ins and result are not available · Older steps were cut' });
    expect(fixture.controller.messages.value.find(message => message.id === 'agent-task:b')).toMatchObject({ replyDisposition: 'final' });
  });
});

describe('sub-agent tab dedupe', () => {
  it('does not duplicate a tool call or reply that streamed live before the page arrived, and keeps log order', async() => {
    // risk: no duplicates — overlapping page and live events show each step once.
    const fixture = new Fixture();
    fixture.pages.newest = fixture.page(fullPage);
    const liveTool: ToolMessage = { id: asMessageId('1795999000000_tool_call-1'), kind: 'tool', tool: 'Shell', desc: '', status: 'ok', createdAt: at(4) };
    fixture.controller.appendMessage(liveTool);
    fixture.controller.appendMessage({ id: asMessageId('live-result'), kind: 'sulla', text: 'Fixed login and logout;\n PR opened.', createdAt: at(9) });
    await fixture.tab().open();

    const ids = fixture.ids();
    expect(ids.filter(id => id.includes('call-1') || id === 'agent-task:e4')).toEqual(['1795999000000_tool_call-1']);
    expect(ids.filter(id => id === 'live-result' || id === 'agent-task:e8')).toEqual(['live-result']);
    // The live copy takes the log entry's place, so history still reads in order.
    expect(ids.indexOf('1795999000000_tool_call-1')).toBeLessThan(ids.indexOf('agent-task:e5'));
    expect(ids).toHaveLength(8);
  });

  it('drops live events that repeat logged entries and copies a finished status onto the logged row', async() => {
    // risk: no duplicates — live updates after hydration must not add a second card.
    const fixture = new Fixture();
    fixture.pages.newest = fixture.page([entry('r1', 'tool', 1, { tool: { callId: 'call-9', name: 'exec', argsPreview: '{}', resultPreview: '', status: 'running', durationMs: null, hasMore: false } })]);
    const tab = fixture.tab();
    await tab.open();

    const running: ToolMessage = { id: asMessageId('1795999000001_tool_call-9'), kind: 'tool', tool: 'Shell', desc: '', status: 'running', createdAt: 3 };
    expect(tab.absorbLive(running)).toBe(true);
    expect(tab.absorbLive({ ...running, status: 'ok', output: 'done' })).toBe(true);
    const fresh: ToolMessage = { ...running, id: asMessageId('1795999000002_tool_call-10') };
    expect(tab.absorbLive(fresh)).toBe(false);

    expect(fixture.controller.messages.value).toHaveLength(1);
    expect(fixture.controller.messages.value[0]).toMatchObject({ id: 'agent-task:r1', status: 'ok', output: 'done' });
  });

  it('shows the history once when the tab is closed and reopened', async() => {
    // risk: no duplicates — reopening restores the saved thread and re-reads the log.
    const fixture = new Fixture();
    fixture.pages.newest = fixture.page(fullPage);
    await fixture.tab().open();
    const before = fixture.ids();
    await fixture.tab().open();
    expect(fixture.ids()).toEqual(before);

    const reopened = new Fixture();
    reopened.pages.newest = fixture.pages.newest;
    reopened.controller.mergeCanonicalHistory(fixture.controller.messages.value as Message[]);
    await reopened.tab().open();
    expect(reopened.ids()).toEqual(before);
  });

  it('loads older pages before the oldest shown entry and stops at the start', async() => {
    // risk: data accuracy — long conversations page backwards without gaps or repeats.
    const fixture = new Fixture();
    fixture.pages.newest = fixture.page([entry('n1', 'assistant', 10, { text: 'newest' })], 'cur-1');
    fixture.pages['cur-1'] = fixture.page([entry('o1', 'brief', 1, { text: 'brief' }), entry('o2', 'assistant', 2, { text: 'older' })], null);
    const hydrator = (await fixture.tab().open())!;

    const older = await hydrator.loadOlder();
    expect(older?.map(message => String(message.id))).toEqual(['agent-task:o1', 'agent-task:o2']);
    fixture.controller.prependOlder(older!);
    expect(fixture.ids()).toEqual(['agent-task:o1', 'agent-task:o2', 'agent-task:n1']);
    expect(await hydrator.loadOlder()).toBeNull();
    expect(fixture.channels('agents:task-transcript').map(call => (call.args[0] as { before?: string }).before)).toEqual([undefined, 'cur-1']);
  });
});

describe('sub-agent tab composer', () => {
  it('steers the running task through agents:message-job exactly once, idle or running, and never starts a run', async() => {
    // risk: irreversible side effects — typing must steer the existing run, never start a new one.
    const fixture = new Fixture();
    fixture.pages.newest = fixture.page([], null, { task: { ...fixture.page([]).task, ...running } });
    const tab = fixture.tab();
    const { sendHandler, injectHandler } = fixture.wire(tab);
    await tab.open();

    fixture.controller.send('  check the logout path  ');
    await vi.waitFor(() => expect(fixture.channels('agents:message-job')).toHaveLength(1));
    (fixture.controller.runState as { value: unknown }).value = { phase: 'thinking', since: Date.now() };
    fixture.controller.send('and the tests');
    await vi.waitFor(() => expect(fixture.channels('agents:message-job')).toHaveLength(2));

    expect(fixture.channels('agents:message-job').map(call => call.args)).toEqual([['job-1', 0, 'check the logout path'], ['job-1', 0, 'and the tests']]);
    expect(sendHandler).not.toHaveBeenCalled();
    expect(injectHandler).not.toHaveBeenCalled();
    expect(fixture.controller.queue.value).toHaveLength(0);
    expect(fixture.controller.messages.value.filter(message => message.kind === 'user').map(message => (message as { text: string }).text))
      .toEqual(['check the logout path', 'and the tests']);
  });

  it('never steers a read-only or thread-only tab', async() => {
    // risk: permissions — a finished agent or an expired job record cannot be messaged.
    const fixture = new Fixture();
    fixture.metadata = { ...fixture.metadata, readOnly: true, finishNote: 'This agent finished completed at 4:10 PM' };
    const tab = fixture.tab();
    expect(tab.context.finishNote.value).toBe('This agent finished completed at 4:10 PM');
    expect(await tab.composer.steer('hello')).toMatchObject({ ok: false });

    const threadOnly = new Fixture();
    threadOnly.metadata = { threadId: 'thread-old', readOnly: true };
    const old = threadOnly.tab();
    expect(old.context.identity.value).toEqual({ threadId: 'thread-old' });
    expect(old.context.readOnly.value).toBe(true);
    expect(await old.composer.steer('hello')).toMatchObject({ ok: false });

    expect([...fixture.channels('agents:message-job'), ...threadOnly.channels('agents:message-job')]).toHaveLength(0);
  });

  it('reports a refused steer as one notice instead of retrying or starting a run', async() => {
    // risk: irreversible side effects — a stale task must not be retried silently.
    const fixture = new Fixture();
    fixture.steerResult = { ok: false, stale: true, error: 'Job job-1 task 0 is no longer live.' };
    const result = await fixture.tab().composer.steer('ping');
    expect(result).toEqual({ ok: false, error: 'Job job-1 task 0 is no longer live.' });
    expect(fixture.channels('agents:message-job')).toHaveLength(1);
    expect(fixture.controller.messages.value.filter(message => message.kind === 'notice')).toHaveLength(1);
  });

  it('leaves ordinary chats and agent-owned lead tabs alone', () => {
    // risk: business logic — only sub-agent task tabs are steer-only.
    expect(AgentTaskTabContext.parse(undefined)).toBeNull();
    expect(AgentTaskTabContext.parse({ threadId: 't', contractId: 'job-lead' })).toBeNull();
    expect(AgentTaskTabContext.parse({ threadId: 't', contractId: 'job-7#2' })).toEqual({ jobId: 'job-7', taskIndex: 2, threadId: 't' });
  });
});

describe('sub-agent tab fails closed until it knows its task', () => {
  it('refuses Enter while the tab metadata is still loading, then steers once it resolves', async() => {
    // risk: irreversible side effects — a send raced ahead of the identity must never start a new run.
    const fixture = new Fixture();
    fixture.pages.newest = fixture.page([], null, { task: { ...fixture.page([]).task, ...running } });
    const metadata = shallowRef<AgentTaskTabMetadata | undefined>(undefined);
    const tab = fixture.tab(() => metadata.value);
    const { sendHandler, injectHandler } = fixture.wire(tab);
    const opened = tab.open();

    fixture.controller.send('first words');
    await vi.waitFor(() => expect(fixture.notices()).toHaveLength(1));
    expect(fixture.steers()).toEqual([]);
    expect(fixture.controller.queue.value).toHaveLength(0);

    metadata.value = fixture.metadata;
    await opened;
    fixture.controller.send('second words');
    await vi.waitFor(() => expect(fixture.steers()).toEqual([['job-1', 0, 'second words']]));
    expect(sendHandler).not.toHaveBeenCalled();
    expect(injectHandler).not.toHaveBeenCalled();
  });

  it('hands sends back to the normal chat path once the tab resolves as an ordinary chat', async() => {
    // risk: business logic — failing closed must not strand a chat that is not a sub-agent task.
    const fixture = new Fixture();
    const metadata = shallowRef<AgentTaskTabMetadata | null | undefined>(undefined);
    const tab = fixture.tab(() => metadata.value);
    const { sendHandler } = fixture.wire(tab);
    metadata.value = null;
    await tab.context.ready;

    fixture.controller.send('hello');
    expect(sendHandler).toHaveBeenCalledTimes(1);
    expect(fixture.steers()).toEqual([]);
  });

  it('steers a restored queue on Send now and on drain, and a retry, never through the normal send or inject handler', async() => {
    // risk: irreversible side effects — queued, restored or retried text must reach the running task, not a new run.
    const queued = new ChatController();
    queued.runState.value = { phase: 'thinking', since: Date.now() } as never;
    queued.send('queued one');
    queued.send('queued two');
    const saved = queued.serialize();
    expect(saved.queue).toHaveLength(2);

    const fixture = new Fixture();
    fixture.pages.newest = fixture.page([], null, { task: { ...fixture.page([]).task, ...running } });
    fixture.controller.hydrate(saved);
    const tab = fixture.tab();
    const { sendHandler, injectHandler } = fixture.wire(tab);
    await tab.open();

    // "Send now" while the run is going.
    fixture.controller.runState.value = { phase: 'thinking', since: Date.now() } as never;
    fixture.controller.injectQueuedMessage(fixture.controller.queue.value[0].id);
    await vi.waitFor(() => expect(fixture.steers()).toHaveLength(1));
    // Drain once the tab is idle.
    fixture.controller.runState.value = { phase: 'idle' } as never;
    fixture.controller.drainQueueIfIdle();
    await vi.waitFor(() => expect(fixture.steers()).toHaveLength(2));
    // Retry (Transcript's resend: stop, then send the same words again).
    fixture.controller.stop();
    fixture.controller.send('queued two');
    await vi.waitFor(() => expect(fixture.steers()).toHaveLength(3));

    expect(fixture.steers()).toEqual([['job-1', 0, 'queued one'], ['job-1', 0, 'queued two'], ['job-1', 0, 'queued two']]);
    expect(sendHandler).not.toHaveBeenCalled();
    expect(injectHandler).not.toHaveBeenCalled();
    expect(fixture.controller.queue.value).toHaveLength(0);
  });

  it('refuses a queued item with files instead of dropping them silently or sending it as a new run', async() => {
    // risk: irreversible side effects — attachments cannot reach a running agent; say so once.
    const fixture = new Fixture();
    fixture.pages.newest = fixture.page([], null, { task: { ...fixture.page([]).task, ...running } });
    const tab = fixture.tab();
    const { sendHandler } = fixture.wire(tab);
    await tab.open();
    fixture.controller.send('see file', [{ id: 'att-1', name: 'a.txt', size: 1, mime: 'text/plain' } as never]);
    await vi.waitFor(() => expect(fixture.notices()).toHaveLength(1));
    expect(fixture.steers()).toEqual([]);
    expect(sendHandler).not.toHaveBeenCalled();
  });
});

describe('sub-agent tab word matching is one-to-one', () => {
  it('shows two identical steers from the log once each when one optimistic bubble is on screen', async() => {
    // risk: data accuracy — repeating the same words must never hide a real log entry.
    const fixture = new Fixture();
    fixture.controller.appendMessage({ id: asMessageId('agent-steer-1-1'), kind: 'user', text: 'run the tests', createdAt: at(21) });
    fixture.pages.newest = fixture.page([
      entry('s1', 'steer', 10, { text: 'run the tests' }),
      entry('a1', 'assistant', 11, { text: 'Running them.' }),
      entry('s2', 'steer', 20, { text: 'run the tests' }),
    ], null, { task: { ...fixture.page([]).task, ...running } });
    await fixture.tab().open();

    const steers = fixture.controller.messages.value.filter(message => message.kind === 'user');
    expect(steers).toHaveLength(2);
    expect(steers.every(message => (message as { text: string }).text === 'run the tests')).toBe(true);
    expect(new Set(steers.map(message => String(message.id))).size).toBe(2);
    // The bubble stands in for exactly one entry; the other entry is shown itself.
    expect(fixture.ids().filter(id => id === 'agent-steer-1-1')).toHaveLength(1);
    expect(fixture.ids().filter(id => id === 'agent-task:s1' || id === 'agent-task:s2')).toHaveLength(1);
  });

  it('never pairs words across a wide time gap or with more than one candidate', async() => {
    // risk: data accuracy — an old live message with the same words is not this log entry.
    const fixture = new Fixture();
    fixture.controller.appendMessage({ id: asMessageId('live-old'), kind: 'sulla', text: 'Done.', createdAt: at(0) - 3_600_000 });
    fixture.pages.newest = fixture.page([entry('d1', 'assistant', 5, { text: 'Done.' })]);
    const tab = fixture.tab();
    await tab.open();
    expect(fixture.ids()).toEqual(expect.arrayContaining(['live-old', 'agent-task:d1']));


    // Two live replies with the same words near one log entry: ambiguous, so nothing is merged away.
    const twice = new Fixture();
    twice.controller.appendMessage({ id: asMessageId('live-a'), kind: 'sulla', text: 'Same.', createdAt: at(6) });
    twice.controller.appendMessage({ id: asMessageId('live-b'), kind: 'sulla', text: 'Same.', createdAt: at(7) });
    twice.pages.newest = twice.page([entry('x1', 'assistant', 5, { text: 'Same.' })]);
    await twice.tab().open();
    expect(twice.ids()).toEqual(expect.arrayContaining(['live-a', 'live-b', 'agent-task:x1']));
  });

  it('pairs a live reply with its log entry once and lets an identical later reply through', async() => {
    // risk: no duplicates — the same reply streamed live is not shown twice, but a second real reply is.
    const fixture = new Fixture();
    fixture.pages.newest = fixture.page([entry('r1', 'assistant', 5, { text: 'On it.' })], null, { task: { ...fixture.page([]).task, ...running } });
    const tab = fixture.tab();
    await tab.open();
    expect(tab.absorbLive({ id: asMessageId('live-1'), kind: 'sulla', text: 'On it.', createdAt: at(6) })).toBe(true);
    expect(tab.absorbLive({ id: asMessageId('live-2'), kind: 'sulla', text: 'On it.', createdAt: at(7) })).toBe(false);
  });
});

describe('sub-agent tab follows the run to its end', () => {
  it('hides the composer and shows how and when it finished when the run ends while the tab is open', async() => {
    // risk: permissions — a finished agent cannot be messaged, even from a tab opened while it ran.
    const fixture = new Fixture();
    const live = { ...fixture.page([]).task, ...running };
    fixture.pages.newest = fixture.page([entry('b', 'brief', 1, { text: 'Go' })], null, { task: live });
    const tab = fixture.tab();
    await tab.open();
    expect(tab.context.readOnly.value).toBe(false);
    expect(tab.context.finishNote.value).toBeNull();
    expect(fixture.ticks).toHaveLength(1);

    const finishedAt = new Date(at(40)).toISOString();
    fixture.pages.newest = fixture.page([], null, { task: { ...live, status: 'completed', live: false, finishedAt } });
    fixture.ticks[0]();
    await vi.waitFor(() => expect(tab.context.readOnly.value).toBe(true));

    const time = new Date(finishedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    expect(tab.context.finishNote.value).toBe(`This agent finished completed at ${ time }`);
    // Polls read one entry's header only, and stop once the run is over.
    expect((fixture.channels('agents:task-transcript').at(-1)!.args[0] as { limit?: number }).limit).toBe(1);
    expect(fixture.ticks).toHaveLength(0);
    expect(await tab.composer.steer('too late')).toMatchObject({ ok: false });
    expect(fixture.steers()).toEqual([]);
  });

  it('opens a finished task read-only from the log header, whatever the tab metadata says', async() => {
    // risk: permissions — a tab reopened after the run ended must not offer a composer.
    const fixture = new Fixture();
    fixture.pages.newest = fixture.page([entry('b', 'brief', 1, { text: 'Go' })], null, { task: { ...fixture.page([]).task, status: 'failed', live: false, finishedAt: null } });
    const tab = fixture.tab();
    await tab.open();
    expect(tab.context.readOnly.value).toBe(true);
    expect(tab.context.finishNote.value).toBe('This agent finished failed');
    expect(fixture.ticks).toHaveLength(0);
  });
});

describe('sub-agent tab identity from the tab binding', () => {
  it('completes the agentChat binding with the tab contract and thread, so steering and the log reach the right task', () => {
    // risk: data accuracy — the opener binds only job, index, read-only and note; the thread comes from the tab.
    const bound = AgentTaskTabContext.fromTab({ jobId: 'job-4', taskIndex: 1, threadId: undefined, readOnly: false, finishNote: null }, 'job-4#1', 'thread-4');
    expect(AgentTaskTabContext.parse(bound)).toEqual({ jobId: 'job-4', taskIndex: 1, threadId: 'thread-4' });
    // A lead agent's own tab (no task binding) stays an ordinary chat; unknown stays unknown.
    expect(AgentTaskTabContext.parse(AgentTaskTabContext.fromTab(null, 'job-lead', 'thread-lead'))).toBeNull();
    expect(AgentTaskTabContext.fromTab(undefined, 'job-4#1', 'thread-4')).toBeUndefined();
  });

  it('reads an archived thread: tab from the agent log by thread, read-only, without the spawn-tab snapshot', async() => {
    // risk: data accuracy — a pruned job's tab must show its history, not an empty snapshot, and accept no steering.
    const fixture = new Fixture();
    fixture.pages.newest = fixture.page([entry('b', 'brief', 1, { text: 'Old work' })], null, {
      task: { ...fixture.page([]).task, jobId: null, taskIndex: null, threadId: 'thread-old', status: 'lost', live: false },
    });
    const tab = fixture.tab(() => AgentTaskTabContext.fromTab({ readOnly: true, finishNote: null }, 'thread:thread-old', 'thread-old'));
    await tab.open('thread:thread-old', 'thread-old');

    expect(tab.context.identity.value).toEqual({ threadId: 'thread-old' });
    expect(tab.context.readOnly.value).toBe(true);
    expect(fixture.calls.map(call => call.channel)).toEqual(['agents:task-transcript']);
    expect(fixture.calls[0].args[0]).toMatchObject({ threadId: 'thread-old' });
    expect(fixture.ids()).toEqual(['agent-task:b']);
    expect(await tab.composer.steer('hello')).toMatchObject({ ok: false });
    expect(fixture.steers()).toEqual([]);
  });
});

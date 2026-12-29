// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import '../../Support/TestHomeEnv';

import { flushPromises, mount } from '@vue/test-utils';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ref } from 'vue';

import { CitationExtractor } from '@pkg/agent/controllers/CitationExtractor';
import { createMessageDispatcher } from '@pkg/agent/database/models/MessageDispatcher';
import type { ChatMessage } from '@pkg/agent/database/registry/AgentPersonaRegistry';
import Transcript from '@pkg/pages/chat/components/transcript/Transcript.vue';
import { DetailedTraceProjection } from '@pkg/pages/chat/components/transcript/DetailedTraceProjection';
import { TracePayloadSerializer } from '@pkg/pages/chat/components/transcript/TracePayloadSerializer';
import { TranscriptReporting } from '@pkg/pages/chat/components/transcript/toolGroups';
import { CHAT_RUN_STATE_RECONCILER_KEY } from '@pkg/pages/chat/services/ChatRunStateReconciler';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import { CHAT_ACTION_TOAST_KEY, ChatActionToastController } from '@pkg/pages/chat/services/browser/ChatActionToastController';
import { INLINE_BROWSER_SESSION_STORE_KEY, InlineBrowserSessionStore } from '@pkg/pages/chat/services/browser/InlineBrowserSessionStore';
import type { Message, SullaMessage } from '@pkg/pages/chat/models/Message';
import type { ReportingLevel } from '@pkg/pages/chat/models/ReportingLevel';
import { PersonaAdapter } from '@pkg/pages/chat/services/PersonaAdapter';
import { asMessageId, asThreadId } from '@pkg/pages/chat/types/chat';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn((channel: string) => Promise.resolve(channel === 'decisions:list' ? [] : undefined)), send: vi.fn(), sendSync: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

class ReportingFixture {
  readonly ctx = {
    messages: ref<ChatMessage[]>([]).value, graphRunning: ref(false),
    currentActivity: ref(''), toolRunIdToMessageId: new Map(), registry: { setLoading() {} },
  };

  private readonly dispatcher = createMessageDispatcher();
  private readonly adapter = Object.create(PersonaAdapter.prototype);
  readonly reporting = new TranscriptReporting();
  readonly reconciler = { checking: ref(false), checkNow: vi.fn(), setStalled: vi.fn() };

  constructor(readonly chat = new ChatController()) {
    onTestFinished(() => chat.dispose());
    Object.assign(this.adapter, {
      controller: chat, ci: { messages: ref(this.ctx.messages), graphRunning: this.ctx.graphRunning, threadId: ref('fixture-thread') },
      seen: new Set(), seenRunning: new Set(), optimisticUserMessages: new Map(), pendingA2aStatuses: new Map(),
      firstSeenAt: new Map(), firstCompletedAt: new Map(), lastMappedHash: new Map(), lastRawSignature: new Map(),
      persistentArtifacts: new Set(), decisionStatus: new Map(), decisionExpiry: new Map(),
      voiceTranscriptTagger: { userText: (text: string) => text },
    });
  }

  emit(type: 'progress' | 'assistant_message', data: object, id?: string, timestamp?: number,
    agentId = 'fixture-agent', threadId = 'fixture-thread') {
    this.dispatcher.dispatch(this.ctx as any, agentId, threadId, { type, data, id, timestamp } as any);
    this.adapter.syncMessages();
  }

  entries(level: ReportingLevel) {
    return this.reporting.entries(this.chat.messages.value, level, undefined, [], level, this.ctx.graphRunning.value);
  }

  mount(level: ReportingLevel) {
    const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
    if (!scroll) Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value() {} });
    const wrapper = mount(Transcript, {
      props:  { reportingLevel: level },
      // ChatPage provides these to its Transcript (ChatPage.vue provide calls); no inline browser sessions here.
      global: { provide: {
        [ChatControllerKey as symbol]:                this.chat,
        [INLINE_BROWSER_SESSION_STORE_KEY as symbol]: new InlineBrowserSessionStore({ invoke: () => Promise.resolve([]), on: () => undefined } as any),
        [CHAT_ACTION_TOAST_KEY as symbol]:            new ChatActionToastController(),
        [CHAT_RUN_STATE_RECONCILER_KEY as symbol]: this.reconciler,
      } },
    });
    onTestFinished(() => {
      wrapper.unmount();
      if (!scroll) Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
    });
    return wrapper;
  }
}

// risk: layout parity — Detailed must use the exact Standard projection; Brief still filters.
it('keeps the Standard entry projection identical for info and debug while Brief filters', () => {
  const live = new ReportingFixture();
  live.emit('assistant_message', { kind: 'user', content: 'hello' });
  live.emit('assistant_message', { kind: 'thinking', content: 'Preparing your turn…', reportingActivity: 'status' });
  live.emit('assistant_message', { kind: 'citation', citations: [{ num: 1, title: 'Evidence', origin: 'fixture' }] });
  live.chat.appendMessage({
    id: asMessageId('legacy-tool'), createdAt: 1, kind: 'tool', tool: 'Bash',
    recordedToolName: 'Bash', status: 'ok', desc: '', input: '', output: 'done',
  });
  const standard = live.reporting.standardEntries(live.chat.messages.value, 'info');
  const detailed = live.reporting.standardEntries(live.chat.messages.value, 'debug');
  const debugProjection = live.entries('debug');
  expect(detailed).toEqual(standard);
  expect(standard.some(row => row.kind === 'activity' && row.label === 'Tool')).toBe(false);
  expect(debugProjection.some(row => row.kind === 'activity' && row.text === 'Bash · ok')).toBe(true);
  expect(live.reporting.standardEntries(live.chat.messages.value, 'fatal')).not.toEqual(standard);
  expect(live.reporting.standardEntries(live.chat.messages.value, 'fatal').map(row => row.id)).not.toContain(standard.find(row => row.kind === 'card' && row.message.kind === 'user')?.id);
});

// risk: completed answer with stale running UI — all reporting modes must ask the backend to confirm idle.
it('rechecks backend run state after a final reply in Standard, Detailed, and Brief', () => {
  for (const level of ['info', 'debug', 'fatal'] as const) {
    const live = new ReportingFixture();
    const userId = asMessageId(`user-${level}`);
    const id = asMessageId(`final-${level}`);
    const now = Date.now();
    live.chat.appendMessage({ id: userId, kind: 'user', createdAt: now - 1, text: 'Hello' });
    live.chat.transitionRun({ type: 'stream', messageId: id, at: now });
    live.chat.appendMessage({
      id, kind: 'sulla', createdAt: now + 1, text: 'Finished reply', model: 'fixture', replyDisposition: 'final',
    } as SullaMessage);

    live.mount(level);
    expect(live.reconciler.checkNow).toHaveBeenCalledTimes(1);
  }
});

// risk: stalled UI — background rechecks must be owned by the visible transcript without impersonating a manual click.
it('starts and stops stalled checks across remote ownership and thread switches with the reconciler owning the checking state', async() => {
  vi.useFakeTimers();
  const start = 1_800_000_000_000;
  vi.setSystemTime(start);
  const live = new ReportingFixture();
  live.chat.transitionRun({ type: 'send', messageId: asMessageId('run-a'), at: start });
  const wrapper = live.mount('info');

  await vi.advanceTimersByTimeAsync(120_000);
  await wrapper.vm.$nextTick();
  expect(live.reconciler.setStalled).toHaveBeenCalledWith(true);
  expect(live.reconciler.checkNow).toHaveBeenCalled();
  const automaticChecks = live.reconciler.checkNow.mock.calls.length;

  live.reconciler.checking.value = true;
  await wrapper.vm.$nextTick();
  expect(wrapper.get('button[aria-label="Check status"]').attributes('disabled')).toBeDefined();
  expect(wrapper.get('button[aria-label="Check status"]').text()).toBe('Checking…');

  live.chat.remoteRunning.value = true;
  await wrapper.vm.$nextTick();
  expect(live.reconciler.setStalled).toHaveBeenLastCalledWith(false);
  expect(live.reconciler.checkNow).toHaveBeenCalledTimes(automaticChecks);

  live.chat.thread.value = { ...live.chat.thread.value, id: asThreadId('thread-b'), backendThreadId: 'backend-b' };
  await wrapper.vm.$nextTick();
  expect(live.reconciler.setStalled).toHaveBeenLastCalledWith(false);
  wrapper.unmount();
});

// risk: completed tool calls do not leak into Standard, but remain inspectable in Detailed.
it('keeps a completed tool call out of Standard and present in Detailed', () => {
  const live = new ReportingFixture();
  live.chat.appendMessage({
    id: asMessageId('completed-tool'), createdAt: 1, kind: 'tool', tool: 'Bash',
    desc: '', input: '', output: 'done', status: 'ok',
  });

  const standard = live.reporting.standardEntries(live.chat.messages.value, 'info');
  const detailed = live.entries('debug');
  expect(standard.some(row => row.kind === 'activity' && row.text === 'Bash · ok')).toBe(false);
  expect(detailed.some(row => row.kind === 'activity' && row.text === 'Bash · ok')).toBe(true);
});

// risk: Brief either leaks completed mid-turn narration or hides the turn-ending answer.
it('hides explicitly interim completed stream segments in Brief and keeps the final answer', () => {
  const live = new ReportingFixture();
  live.ctx.graphRunning.value = true;
  live.emit('assistant_message', { role: 'user', kind: 'user', content: 'Check the timeline' });
  live.emit('assistant_message', {
    kind: 'streaming', content: 'Interim narration before the tool.', replyStreamId: 'claude-turn', replySegment: 0,
  });
  live.emit('assistant_message', {
    kind: 'streaming_complete', replyStreamId: 'claude-turn', replySegment: 0, replyDisposition: 'interim',
  });
  expect(live.chat.messages.value.find(message => message.kind === 'sulla')).toMatchObject({
    kind: 'sulla', text: 'Interim narration before the tool.', replyDisposition: 'interim',
  });
  expect(live.entries('fatal').filter(entry => entry.kind === 'card').map(entry => entry.message.kind)).toEqual(['user']);

  live.emit('assistant_message', { kind: 'streaming', content: 'Final answer.', replyStreamId: 'claude-turn', replySegment: 1 });
  live.emit('assistant_message', {
    kind: 'streaming_complete', replyStreamId: 'claude-turn', replySegment: 1, replyDisposition: 'final',
  });
  const briefTexts = live.entries('fatal').flatMap(entry => entry.kind === 'card' &&
    (entry.message.kind === 'user' || entry.message.kind === 'sulla') ? [entry.message.text] : []);
  expect(briefTexts).toEqual(['Check the timeline', 'Final answer.']);
  const standardAssistantTexts = live.entries('info').flatMap(entry =>
    entry.kind === 'card' && entry.message.kind === 'sulla' ? [entry.message.text] : []);
  expect(standardAssistantTexts).toEqual(['Interim narration before the tool.', 'Final answer.']);
});

// risk: text integrity — a completed segment must retain its stream identity so
// the next text segment gets a paragraph break without crossing reply/card boundaries.
it('keeps same-stream paragraph breaks after a completed segment and not across other replies', () => {
  const finishFirstSegment = (live: ReportingFixture) => {
    live.ctx.graphRunning.value = true;
    live.emit('assistant_message', { kind: 'streaming', content: 'First paragraph', replyStreamId: 'reply-1' });
    live.emit('assistant_message', { kind: 'streaming_complete', replyStreamId: 'reply-1' });
    expect(live.chat.messages.value[0]).toMatchObject({ kind: 'sulla', text: 'First paragraph', replyStreamId: 'reply-1' });
  };
  const continuationFor = (live: ReportingFixture) => {
    const next = live.chat.messages.value.find(message => message.kind === 'streaming' && message.text === 'Second paragraph');
    expect(next).toBeDefined();
    const entries = live.entries('info');
    return live.reporting.isStreamingContinuation(entries, entries.findIndex(entry => entry.id === next!.id));
  };

  const sameStream = new ReportingFixture();
  finishFirstSegment(sameStream);
  sameStream.emit('progress', { phase: 'tool_call', toolRunId: 'reply-tool', toolName: 'exec', args: { command: 'fixture' } });
  sameStream.emit('progress', { phase: 'tool_result', toolRunId: 'reply-tool', success: true, result: 'done' });
  sameStream.emit('assistant_message', { kind: 'streaming', content: 'Second paragraph', replyStreamId: 'reply-1' });
  expect(sameStream.entries('debug').some(entry => entry.kind === 'activity')).toBe(true);
  expect(continuationFor(sameStream)).toBe(true);

  const differentStream = new ReportingFixture();
  finishFirstSegment(differentStream);
  differentStream.emit('assistant_message', { kind: 'streaming', content: 'Second paragraph', replyStreamId: 'reply-2' });
  expect(continuationFor(differentStream)).toBe(false);

  const interveningCard = new ReportingFixture();
  finishFirstSegment(interveningCard);
  interveningCard.emit('assistant_message', {
    kind: 'citation', citations: [{ num: 1, title: 'Evidence', origin: 'fixture' }],
  });
  interveningCard.emit('assistant_message', { kind: 'streaming', content: 'Second paragraph', replyStreamId: 'reply-1' });
  expect(continuationFor(interveningCard)).toBe(false);
});

// risk: private reasoning or tool payloads escape on live, saved or paged paths;
// work moves ahead of interleaved evidence or duplicates when live state is restored.
it('projects full tool activity without leaking untyped reasoning before and after reload', () => {
  const live = new ReportingFixture();
  live.emit('assistant_message', { kind: 'thinking', content: 'Preparing your turn…', reportingActivity: 'status' });
  live.emit('assistant_message', { kind: 'thinking', content: '💭 PRIVATE_REASONING' });
  live.emit('assistant_message', { kind: 'citation', citations: [{ num: 1, title: 'Evidence', origin: 'fixture' }] });
  live.emit('assistant_message', { kind: 'thinking', content: 'Private buffer\n\n$ echo PRIVATE_LEGACY_COMMAND\n\nPreparing your turn…' });
  live.emit('assistant_message', { kind: 'thinking', content: '$ echo PRIVATE_TYPED_COMMAND', reportingActivity: 'tool' });
  live.emit('progress', { phase: 'tool_call', toolRunId: 'fixture-call', toolName: 'exec', args: { command: 'echo PRIVATE_INPUT' } });
  live.emit('progress', { phase: 'tool_call', toolRunId: 'fixture-call', toolName: 'exec', args: { command: 'echo PRIVATE_INPUT' } });
  live.emit('assistant_message', { kind: 'thinking', content: 'Tools connected — calling model' });

  const debug = live.entries('debug');
  expect(debug.map(row => row.kind === 'activity' ? row.text : row.message.kind)).toEqual([
    'Preparing your turn…', 'citation', '$ echo PRIVATE_TYPED_COMMAND', 'exec · running',
  ]);
  expect(live.entries('info')).toEqual([debug[1]]);
  expect(live.entries('fatal')).toEqual([]);
  expect(JSON.stringify(debug)).not.toMatch(/withheld/i);

  live.emit('progress', { phase: 'tool_result', toolRunId: 'fixture-call', success: false, error: 'PRIVATE_ERROR', result: 'PRIVATE_OUTPUT' });
  const settled = live.entries('debug');
  expect(settled.map(row => row.id)).toEqual(debug.map(row => row.id));
  expect(live.entries('info').some(row => row.kind === 'activity' && row.label === 'Tool')).toBe(false);
  expect(live.entries('debug').some(row => row.kind === 'activity' && row.text === 'exec · error')).toBe(true);
  expect(live.entries('fatal')).toEqual([]);
  expect(JSON.stringify(settled)).not.toMatch(/withheld/i);
  const reopened = new ReportingFixture(new ChatController({ hydrateFrom: JSON.parse(JSON.stringify(live.chat.serialize())) }));
  expect(reopened.entries('debug')).toEqual(settled);
  reopened.chat.prependOlder([...reopened.chat.messages.value, {
    id: asMessageId('legacy-tool'), createdAt: 1, kind: 'tool', tool: 'Bash',
    desc: 'PRIVATE_LEGACY', input: 'PRIVATE_LEGACY', status: 'ok',
  }]);
  expect(reopened.entries('debug').some(row => row.kind === 'activity' && row.text === 'Bash · ok')).toBe(true);
  expect(reopened.entries('info').some(row => row.kind === 'activity' && row.text === 'Bash · ok')).toBe(false);
  expect(reopened.chat.messages.value.some(message => message.id === 'legacy-tool')).toBe(true);
});

// risk: filtering hides an unanswered gate, a deliverable, or a run-ending
// error (which may arrive as an assistant reply instead of an ErrorCard).
it('keeps the original actionable cards and terminal failure at every level', async() => {
  const live = new ReportingFixture();
  const approval: Message = {
    id: asMessageId('pending-approval'), createdAt: 1, kind: 'tool_approval',
    approvalId: 'approve-123', decision: 'pending', reason: 'Human permission required', command: 'review --publish',
  };
  const deliverable: Message = { id: asMessageId('deliverable'), createdAt: 2, kind: 'sulla', model: 'test', text: 'Delivered the requested report.' };
  live.chat.appendMessage(approval);
  live.chat.appendMessage(deliverable);
  live.emit('assistant_message', { kind: 'thinking', content: '$ synthetic command', reportingActivity: 'tool' });
  live.emit('assistant_message', { runEnded: true, content: 'The execution environment stopped.' });
  const wrapper = live.mount('info');
  expect(wrapper.text()).toMatch(/Human permission required|Loading approval details…/);

  for (const level of ['debug', 'fatal', 'info'] as const) {
    await wrapper.setProps({ reportingLevel: level });
    const approvalEntry = live.entries(level).find(row => row.kind === 'card' && row.message.kind === 'tool_approval');
    expect(approvalEntry).toMatchObject({ kind: 'card', message: approval });
    expect(wrapper.text()).toContain('The execution environment stopped.');
    expect(wrapper.text().includes('$ synthetic command')).toBe(level === 'debug');
    expect(wrapper.text()).not.toContain('Details withheld');
    expect(live.entries(level).at(-1)).toMatchObject({ kind: 'card', level: 'fatal' });
  }
});

// risk: a delayed history response from a previously selected thread
// displays that thread's content in the current conversation.
it('ignores an old page if the active thread changes while loading', async() => {
  const live = new ReportingFixture();
  let finishPage!: (data: unknown) => void;
  vi.mocked(ipcRenderer.invoke).mockImplementation((...args) => {
    const [channel] = args;
    if (channel === 'decisions:list') return Promise.resolve([]);
    if (channel === 'chat-messages:message-count') return Promise.resolve({ success: true, count: 5 });
    if (channel === 'chat-messages:load-before') return new Promise(resolve => { finishPage = resolve; });
    return Promise.resolve(undefined);
  });
  onTestFinished(() => { vi.mocked(ipcRenderer.invoke).mockReset(); });
  live.chat.appendMessage({ id: asMessageId('original'), kind: 'user', createdAt: 1, text: 'Original chat' });
  // Older pages are now controller-owned keyset paging (#3666): the controller must know more history exists.
  live.chat.setHistoryPage({ hasMore: true, cursor: null });
  const wrapper = live.mount('debug');
  await flushPromises();
  await wrapper.get('.scroller').trigger('scroll');
  await flushPromises();
  expect(finishPage).toBeTypeOf('function');

  live.chat.thread.value = { ...live.chat.thread.value, id: asThreadId('another-thread'), messages: [] };
  finishPage({ success: true, data: [{ id: asMessageId('older'), kind: 'user', createdAt: 0, text: 'Private past chat' }] });
  await flushPromises();
  expect(live.chat.messages.value).toEqual([]);
  expect(wrapper.text()).not.toContain('Private past chat');
});


// risk: decision-driven legacy runs have no intervening user message; preserve the last normal
// reply on both sides of the persisted decision trigger without duplicating the follow-up on reload.
it.each(['Yes', 'No'])('attributes only the explicit %s answer reply live and after a dated reload', (answer) => {
  const clock = vi.spyOn(Date, 'now');
  onTestFinished(() => clock.mockRestore());
  clock.mockReturnValue(Date.parse('2026-10-14T12:00:00Z'));
  const live = new ReportingFixture();
  live.emit('assistant_message', { kind: 'streaming', content: 'Earlier unrelated reply', replyStreamId: 'reply-ordinary' });
  const question = {
    id: asMessageId('question-line'), createdAt: Date.now(), kind: 'tool_question', status: 'pending',
    questionId: 'question-1', questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }],
  } satisfies Message;
  live.chat.appendMessage(question);
  live.chat.updateMessage(question.id, {
    status: 'answered', answers: [{ question: 'Proceed?', selected: [answer] }],
  });
  live.emit('assistant_message', { kind: 'streaming', content: 'Earlier unrelated reply, updated', replyStreamId: 'reply-ordinary' });
  live.emit('assistant_message', { kind: 'streaming_complete', replyStreamId: 'reply-ordinary' });
  live.emit('assistant_message', { kind: 'streaming', content: 'Decision follow-up', decisionFollowUpId: 'question-1', replyStreamId: 'reply-decision' });
  live.emit('assistant_message', { kind: 'streaming_complete', decisionFollowUpId: 'question-1', replyStreamId: 'reply-decision' });
  live.emit('assistant_message', { kind: 'text', content: 'Decision follow-up', decisionFollowUpId: 'question-1' });
  live.emit('assistant_message', { kind: 'text', content: 'Separate neighboring reply' });
  live.emit('assistant_message', { kind: 'text', content: 'Later ordinary reply' });
  live.ctx.graphRunning.value = false;

  const texts = (fx: ReportingFixture, level: ReportingLevel) => fx.entries(level).flatMap(row =>
    row.kind === 'card' && (row.message.kind === 'sulla' || row.message.kind === 'streaming') ? [row.message.text] : []);
  const brief = ['Earlier unrelated reply, updated', 'Later ordinary reply'];
  expect(texts(live, 'fatal')).toEqual(brief);
  expect(texts(live, 'info')).toEqual(['Earlier unrelated reply, updated', 'Decision follow-up', 'Separate neighboring reply', 'Later ordinary reply']);
  expect(live.entries('fatal').find(row => row.id === question.id)).toMatchObject({
    message: { status: 'answered', answers: [{ question: 'Proceed?', selected: [answer] }] },
  });
  clock.mockReturnValue(Date.parse('2026-11-21T12:00:00Z'));
  const reopened = new ReportingFixture(new ChatController({ hydrateFrom: JSON.parse(JSON.stringify(live.chat.serialize())) }));
  expect(reopened.entries('info').map(row => row.createdAt)).toEqual(live.entries('info').map(row => row.createdAt));
  const separate = new ReportingFixture(new ChatController());
  separate.chat.thread.value = { ...separate.chat.thread.value, id: asThreadId('separate-chat') };
  separate.emit('assistant_message', { kind: 'text', content: 'Decision follow-up' });
  separate.ctx.graphRunning.value = false;
  expect(texts(separate, 'fatal')).toEqual(['Decision follow-up']);
  expect(texts(reopened, 'fatal')).toEqual(brief);
  expect(texts(reopened, 'debug')).toEqual(texts(live, 'info'));
});

// risk: a resumed answer's tagged stream can overwrite an unlinked stream,
// or promote narration to Brief merely because the text resembles a deliverable.
it('keeps decision-turn streams separate and honors explicit deliverable intent, not markup', () => {
  const live = new ReportingFixture();
  live.emit('assistant_message', { kind: 'streaming', content: 'Same prefix in ordinary output' });
  live.emit('assistant_message', { kind: 'streaming', content: 'Same prefix in decision follow-up', decisionFollowUpId: 'claimed-question' });
  const rows = live.entries('info').filter(row => row.kind === 'card');
  expect(rows.map(row => row.label)).toEqual(['Reply', 'Follow-up']);
  expect(live.entries('fatal')).toEqual([]);
  live.emit('assistant_message', { kind: 'streaming', content: 'Same prefix in decision follow-up <html><body>Report</body></html>', decisionFollowUpId: 'claimed-question' });
  expect(live.entries('fatal')).toEqual([]);
  live.emit('assistant_message', { kind: 'text', content: 'Report ready', decisionFollowUpId: 'claimed-question', agentReporting: 'brief' });
  expect(live.entries('fatal').map(row => row.id)).toEqual([live.chat.messages.value.at(-1)?.id]);
});

// risk: an older decision-linked deliverable disappears at Brief, or prose overrides recorded intent.
it('preserves structured legacy decision attachments at Brief without overriding explicit intent', () => {
  const live = new ReportingFixture();
  const fileReferences = [{ fileId: 'file-1', versionId: 'v1', path: 'report.md', name: 'report.md' }];
  const emit = (content: string, fields: object = {}) => live.emit('assistant_message', {
    kind: 'text', decisionFollowUpId: 'decision-1', content, ...fields,
  });
  emit('Legacy attachment', { fileReferences });
  emit('Explicit routine update', { fileReferences, agentReporting: 'standard' });
  emit('Explicit important reply', { agentReporting: 'brief' });
  emit('Mere claim: report attached');
  emit('Inline link only: sulla-file://file-1?version=v1');
  live.emit('assistant_message', {
    kind: 'streaming', decisionFollowUpId: 'decision-2', content: 'Streamed legacy attachment',
  });
  live.emit('assistant_message', { kind: 'streaming_complete', decisionFollowUpId: 'decision-2' });
  live.emit('assistant_message', {
    kind: 'text', decisionFollowUpId: 'decision-2', content: 'Streamed legacy attachment',
    metadata: { fileReferences },
  });

  const reopened = new ReportingFixture(new ChatController({ hydrateFrom: JSON.parse(JSON.stringify(live.chat.serialize())) }));
  for (const fixture of [live, reopened]) {
    const replies = (level: ReportingLevel) => fixture.entries(level)
      .flatMap(row => row.kind === 'card' && row.message.kind === 'sulla' ? [row.message] : []);
    expect(replies('fatal').map(message => message.text)).toEqual([
      'Legacy attachment', 'Explicit important reply', 'Streamed legacy attachment',
    ]);
    expect(replies('info')).toHaveLength(6);
    expect(replies('fatal')[0].fileReferences?.[0].fileRef?.fileId).toBe('file-1');
    expect(replies('info')[4].fileReferences?.[0].fileRef?.fileId).toBe('file-1');
  }
});

// risk: switching models/agents rewrites historical attribution; filtering
// hides the visible reply's controls; completion credits a different attempt.
it('keeps recorded reply attribution and its actions together across levels and reload', async() => {
  const live = new ReportingFixture();
  const legacyAt = Date.UTC(2026, 10, 14, 17, 41);
  live.chat.appendMessage({
    id: asMessageId('legacy-reply'), kind: 'sulla', text: 'Legacy answer', createdAt: legacyAt,
    model: 'Former picker label', by: { agent: 'Former picker agent', model: 'Former picker label' },
  });
  live.emit('assistant_message', {
    kind: 'streaming', content: 'Recorded answer', replyStreamId: 'run-a',
    replyAttribution: { agent: 'Research Agent', model: 'selected-model' },
  });
  live.emit('assistant_message', { kind: 'streaming_complete', replyStreamId: 'run-b', reportedModel: 'wrong-model' });
  expect(live.chat.messages.value.at(-1)?.kind).toBe('streaming');
  live.emit('assistant_message', { kind: 'streaming_complete', replyStreamId: 'run-a', reportedModel: 'reported-model', agentReporting: 'brief' });
  live.emit('assistant_message', {
    kind: 'text', content: 'Decision follow-up', decisionFollowUpId: 'decision-1',
    replyAttribution: { agent: 'Approvals Agent', model: 'follow-up-model' },
  });

  const reopened = new ReportingFixture(new ChatController({ hydrateFrom: JSON.parse(JSON.stringify(live.chat.serialize())) }));
  reopened.chat.model.value = { ...reopened.chat.model.value, name: 'Current picker label' };
  const wrapper = reopened.mount('info');
  const actionRows = () => wrapper.findAll('.tact-sulla');
  expect(actionRows()).toHaveLength(3);
  const [legacy, recorded, followUp] = actionRows();
  const standardActionText = actionRows().map(row => row.text());
  expect(legacy.text()).toContain('Agent not recorded');
  expect(legacy.text()).not.toContain('Model not recorded');
  expect(legacy.get('time').attributes('datetime')).toBe(new Date(legacyAt).toISOString());
  expect(recorded.text()).toContain('Research Agent');
  expect(recorded.text()).not.toContain('reported-model');
  expect(wrapper.text()).not.toMatch(/picker label|picker agent|selected-model|wrong-model/);
  expect(wrapper.findAll('.chat-turn.sulla .chat-role, .chat-turn.sulla .noir-avatar')).toHaveLength(0);
  expect(recorded.classes()).not.toContain('tact-latest');
  expect(followUp.classes()).not.toContain('tact-latest');

  await wrapper.setProps({ reportingLevel: 'debug' });
  expect(actionRows().map(row => row.text())).toEqual(standardActionText);
  expect(recorded.text()).toContain('Research Agent');
  expect(recorded.text()).not.toContain('reported-model');
  expect(wrapper.text()).toContain('reported-model');
  await wrapper.setProps({ reportingLevel: 'fatal' });
  const newestVisible = actionRows().find(row => row.text().includes('Research Agent'))!;
  expect(newestVisible.text()).toBe(standardActionText[1]);

  // Preserve the existing Reply, Regenerate and Pin dispatches; Copy and Fork
  // remain on the same row (Fork is still the existing visual placeholder).
  const recordedId = live.chat.messages.value.find(message => message.kind === 'sulla' && message.text === 'Recorded answer')!.id;
  const regenerate = vi.spyOn(reopened.chat, 'regenerate').mockImplementation(() => {});
  const pin = vi.spyOn(reopened.chat, 'togglePin');
  const reply = vi.fn();
  window.addEventListener('chat:reply', reply, { once: true });
  onTestFinished(() => window.removeEventListener('chat:reply', reply));
  await newestVisible.get('button[title="Reply to this message"]').trigger('click');
  expect(reply.mock.calls[0][0].detail.excerpt).toBe('Recorded answer');
  await newestVisible.get('button[aria-label="Regenerate"]').trigger('click');
  expect(regenerate).toHaveBeenCalledWith(recordedId);
  await newestVisible.get('button[aria-label="Pin"]').trigger('click');
  expect(pin).toHaveBeenCalledWith(recordedId);
  expect(newestVisible.get('button[aria-label="Unpin"]').attributes('aria-pressed')).toBe('true');
});

// risk: losing evidence or rendering it twice on streaming replay / rehydrate;
// Brief must not reveal reference titles or URLs.
it('renders ordered citation and report links directly at Standard and Detailed on stream, replay and reload', async() => {
  const live = new ReportingFixture();
  const wrapper = live.mount('info');
  live.emit('assistant_message', { kind: 'streaming', content: 'Streamed answer' });
  const deliver = vi.fn();
  const extractor = new CitationExtractor(deliver);
  const raw = { content: 'Streamed answer\n<citations>' +
    '<source num="3" title="First external source" origin="example.com" url="https://example.com/a" />' +
    '<source num="1" title="Saved report" origin="Projects/qa/audit.md" />' +
    '<source num="1" title="Saved report" origin="Projects/qa/audit.md" />' +
    '<source num="3" title="Last external source" origin="example.com" url="https://example.com/b" />' +
    '</citations>', metadata: { tokens_used: 1, time_spent: 1 } };
  expect(extractor.processComplete(raw, { state: {} } as any)).toBe('Streamed answer');
  expect(deliver).toHaveBeenCalledTimes(1);
  const evidence = deliver.mock.calls[0][4] as { citationId: string; citations: unknown[] };
  live.emit('assistant_message', { kind: 'citation', ...evidence });
  await wrapper.setProps({ reportingLevel: 'debug' });
  expect(live.chat.messages.value[0].kind).toBe('streaming');
  expect(wrapper.findAll('ul.supporting-reports')).toHaveLength(1);
  live.emit('assistant_message', { kind: 'streaming_complete' });
  live.emit('assistant_message', { kind: 'citation', ...evidence });

  const titles = ['First external source', 'Saved report', 'Last external source'];
  await wrapper.setProps({ reportingLevel: 'fatal' });
  expect(wrapper.find('.supporting-reports').exists()).toBe(false);
  await wrapper.setProps({ reportingLevel: 'info' });
  expect(wrapper.findAll('.report-row b').map(row => row.text())).toEqual(titles);
  await wrapper.setProps({ reportingLevel: 'debug' });
  expect(wrapper.findAll('ul.supporting-reports')).toHaveLength(1);
  expect(wrapper.findAll('.report-row b').map(row => row.text())).toEqual(titles);
  expect(wrapper.findAll('.report-row a').map(link => link.attributes('href'))).toEqual([
    'https://example.com/a', 'https://example.com/b',
  ]);
  expect(wrapper.get('.report-row button').text()).toContain('Read report');

  const reopened = new ReportingFixture(new ChatController({ hydrateFrom: JSON.parse(JSON.stringify(live.chat.serialize())) }));
  reopened.emit('assistant_message', { kind: 'citation', ...evidence });
  const hydrated = reopened.mount('debug');
  expect(hydrated.findAll('.report-row b').map(row => row.text())).toEqual(titles);
  reopened.emit('assistant_message', { kind: 'citation', ...evidence, citationId: evidence.citationId.replace(/.$/, c => c === 'f' ? '0' : 'f') });
  await flushPromises();
  // An independent reply may legitimately cite the same source again.
  expect(hydrated.findAll('.report-row b').map(row => row.text())).toEqual([...titles, ...titles]);
});

// risk: losing recorded provenance or exposing payloads in the shared Standard entries.
it('retains exact tool data and recorded timestamps through Detailed projection and reload', async() => {
  const live = new ReportingFixture();
  live.emit('progress', { phase: 'tool_call', toolRunId: 'benign-run', toolName: 'exec', args: { command: 'echo fixture' } });
  live.emit('progress', { phase: 'tool_result', toolRunId: 'benign-run', success: true, result: 'FIXTURE_OUTPUT' });
  live.chat.appendMessage({
    id: asMessageId('undated-status'), kind: 'thinking', createdAt: 0,
    thoughts: ['Preparing your turn…'], reportingActivity: 'status', startedAt: 0, completed: true,
  });
  const saved = JSON.stringify(live.chat.serialize());
  const originalRecords = JSON.stringify(live.chat.messages.value);
  const tool = live.chat.messages.value.find(message => message.kind === 'tool')!;
  const reopened = new ReportingFixture(new ChatController({ hydrateFrom: JSON.parse(saved) }));
  for (const fixture of [live, reopened]) {
    const standardEntries = fixture.reporting.standardEntries(fixture.chat.messages.value, 'info');
    const turns = new DetailedTraceProjection().project(fixture.chat.messages.value, standardEntries);
    const rows = turns.flatMap(turn => turn.rows);
    const trace = rows.find(row => row.kind === 'tool')!;
    expect(trace).toMatchObject({ target: 'exec', status: 'ok', at: tool.createdAt });
    expect(JSON.parse(trace.payload!.serialize())).toMatchObject({ input: tool.input, output: 'FIXTURE_OUTPUT' });
    expect(rows).toContainEqual(expect.objectContaining({ at: 0, target: 'Preparing your turn…' }));
    expect(JSON.stringify(fixture.chat.messages.value)).toBe(originalRecords);
  }

  const wrapper = reopened.mount('info');
  expect(wrapper.findAll('.report-activity-text').map(row => row.text())).not.toContain('Shell · Completed');
  await wrapper.setProps({ reportingLevel: 'debug' });
  expect(wrapper.text()).toContain('exec');
  expect(wrapper.get('li.dtr-row[data-kind="tool"]').text()).toContain('ok');
  await wrapper.get('li.dtr-row[data-kind="tool"] button').trigger('click');
  expect(wrapper.get('li.dtr-row[data-kind="tool"] pre').text()).toContain('FIXTURE_OUTPUT');
  await wrapper.setProps({ reportingLevel: 'fatal' });
  expect(wrapper.text()).not.toContain('FIXTURE_OUTPUT');
});

// risk: Brief loses a deliverable or picks up structured narration by reading its prose;
// a final stream classification must not change earlier segments or another stream.
it('keeps producer-classified narration and deliverables apart across streaming and save/restore', () => {
  const live = new ReportingFixture();
  live.emit('assistant_message', { kind: 'text', content: 'Legacy report-looking sentence' });
  live.emit('assistant_message', { kind: 'streaming', content: 'Report ready', replyStreamId: 'producer-turn' });
  live.emit('assistant_message', { kind: 'streaming_complete', replyStreamId: 'producer-turn', agentReporting: 'standard' });
  live.emit('assistant_message', { kind: 'streaming', content: 'Opening it now', replyStreamId: 'producer-turn' });
  live.emit('assistant_message', { kind: 'streaming_complete', replyStreamId: 'unrelated-turn', agentReporting: 'standard' });
  live.emit('assistant_message', { kind: 'streaming_complete', replyStreamId: 'producer-turn', agentReporting: 'brief', reportedModel: 'actual-model' });
  live.emit('assistant_message', { kind: 'proactive', headline: 'Action needed', body: 'Review fixture', agentReporting: 'brief' });
  live.emit('assistant_message', { kind: 'proactive', headline: 'Progress', body: 'Routine update', agentReporting: 'standard' });

  const reopened = new ReportingFixture(new ChatController({ hydrateFrom: JSON.parse(JSON.stringify(live.chat.serialize())) }));
  const finalReply = live.chat.messages.value.find(message => message.kind === 'sulla' && message.text === 'Opening it now')!;
  const actionNeeded = live.chat.messages.value.find(message => message.kind === 'proactive' && message.headline === 'Action needed')!;
  const briefs = [finalReply.id, actionNeeded.id];
  expect(reopened.entries('fatal').map(row => row.id)).toEqual(briefs);
  expect(reopened.entries('info').map(row => row.id)).toEqual(live.chat.messages.value.map(message => message.id));
  expect(reopened.entries('fatal')[0]).toMatchObject({ message: {
    text: 'Opening it now', agentReporting: 'brief', replyAttribution: { model: 'actual-model' },
  } });
  expect(reopened.chat.messages.value.filter(message =>
    (message.kind === 'sulla' || message.kind === 'streaming') && message.replyStreamId === 'producer-turn',
  ).map(message => (message as Pick<SullaMessage, 'replyAttribution'>).replyAttribution?.model)).toEqual(['actual-model', 'actual-model']);
});

// risk: data accuracy — a user/approval/question boundary must split one provider call into bubbles
// without letting final classification overwrite earlier narration or lose model attribution.
it.each(['user', 'tool_approval', 'tool_question'] as const)('keeps same-ID segments sane across a %s boundary', boundary => {
  const live = new ReportingFixture();
  const replyStreamId = `boundary-${ boundary }`;
  const first = 'Narration before the boundary.';
  const last = 'Narration after the boundary.';
  live.ctx.graphRunning.value = true;
  live.emit('assistant_message', { kind: 'streaming', content: first, replyStreamId });

  if (boundary === 'user') {
    live.ctx.messages.push({ id: 'user-boundary', channelId: 'fixture-agent', threadId: 'fixture-thread',
      role: 'user', kind: 'user', content: 'User turn boundary' } as any);
  }
  else if (boundary === 'tool_approval') {
    live.emit('assistant_message', { kind: 'tool_approval', toolApproval: {
      approvalId: 'fixture-approval', reason: 'Approve fixture command', command: 'echo fixture',
    } });
  }
  else {
    live.emit('assistant_message', { kind: 'tool_question', toolQuestion: {
      questionId: 'fixture-question', questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }],
    } });
  }

  live.emit('assistant_message', { kind: 'streaming', content: last, replyStreamId });
  const segments = live.ctx.messages.filter(message => message.kind === 'streaming');
  expect(segments.map(message => message.content)).toEqual([first, last]);
  live.emit('assistant_message', {
    kind: 'streaming_complete', replyStreamId, agentReporting: 'brief', reportedModel: 'selected-fixture-model',
  });

  expect(segments.map(message => message.agentReporting)).toEqual([undefined, 'brief']);
  expect(segments.every(message => (message as any)._completed)).toBe(true);
  expect(segments.map(message => message.replyAttribution?.model)).toEqual(['selected-fixture-model', 'selected-fixture-model']);
  expect(live.entries('fatal').filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '')).toEqual(boundary === 'user' ? [first, last] : [last]);
});

// risk: a hidden operation leaks across threads or exposes private arguments/results;
// visibility filtering must not reorder or discard authorized retained activity.
it('keeps safe thread-bound activities, patches and memory at their cumulative levels', () => {
  const live = new ReportingFixture();
  live.chat.appendMessage({ id: asMessageId('patch-fixture'), kind: 'patch', createdAt: 1,
    path: 'synthetic.txt', stat: { added: 1, removed: 0 }, state: 'applied', hunks: [] });
  live.chat.appendMessage({ id: asMessageId('memory-fixture'), kind: 'memory', createdAt: 2,
    memId: 'synthetic-memory', action: 'saved' });
  const activity = (chatToolActivity: string, thread_id = 'fixture-thread') =>
    live.emit('assistant_message', { kind: 'chat_tool_activity', thread_id, chatToolActivity, content: 'PRIVATE_RAW' });
  activity('artifact-opened', 'another-thread');
  activity('browser:PRIVATE_URL:Failed');
  activity('artifact-opened');
  expect(live.ctx.graphRunning.value).toBe(false);
  live.emit('progress', { phase: 'tool_call', toolRunId: 'hidden-run', toolName: 'background_browse', args: { action: 'read', url: 'PRIVATE_URL' } });
  activity('browser:read:Running');
  activity('browser:read:Failed');
  live.emit('progress', { phase: 'tool_result', toolRunId: 'hidden-run', success: false, error: 'PRIVATE_RESULT' });
  activity('browser:list:Completed');

  expect(live.entries('fatal')).toEqual([]);
  expect(live.entries('info').map(row => row.id)).toEqual(['patch-fixture']);
  const reopened = new ReportingFixture(new ChatController({ hydrateFrom: JSON.parse(JSON.stringify(live.chat.serialize())) }));
  expect(reopened.entries('debug').map(row => row.kind === 'card' ? row.message.kind : row.text)).toEqual([
    'patch', 'memory', 'browser:PRIVATE_URL:Failed', 'Artifact opened', 'background_browse · error',
    'Hidden browser · read · Running', 'Hidden browser · read · Failed', 'Hidden browser · list · Completed',
  ]);
  expect(JSON.stringify(live.ctx.messages)).toContain('PRIVATE_RESULT');
});

// risk: replay duplicates lifecycle rows, or deduplication swallows distinct operations or changes their order.
it('deduplicates lifecycle envelope redelivery in scope without losing phases, operations or saved order', () => {
  const live = new ReportingFixture();
  const timestamp = Date.now();
  const activity = (fixture: ReportingFixture, id: string, chatToolActivity: string,
    agentId = 'fixture-agent', thread_id = 'fixture-thread') => fixture.emit('assistant_message', {
    kind: 'chat_tool_activity', thread_id, chatToolActivity,
  }, id, timestamp, agentId, thread_id);
  activity(live, 'read-a-start', 'browser:read:Running');
  live.emit('assistant_message', { kind: 'text', content: 'Interleaved reply' });
  activity(live, 'read-a-end', 'browser:read:Completed');
  activity(live, 'read-b-start', 'browser:read:Running');
  activity(live, 'read-b-end', 'browser:read:Completed');
  activity(live, 'read-a-start', 'browser:read:Running');
  activity(live, 'read-a-end', 'browser:read:Completed');
  activity(live, 'artifact-a', 'artifact-opened');
  activity(live, 'artifact-a', 'artifact-opened');
  activity(live, 'artifact-b', 'artifact-opened');

  const expected = [
    'Hidden browser · read · Running', 'Interleaved reply', 'Hidden browser · read · Completed',
    'Hidden browser · read · Running', 'Hidden browser · read · Completed', 'Artifact opened', 'Artifact opened',
  ];
  const rows = (fixture: ReportingFixture) => fixture.entries('debug')
    .map(row => row.kind === 'activity' ? row.text : row.message.kind === 'sulla' ? row.message.text : row.message.kind);
  expect(rows(live)).toEqual(expected);
  const reopened = new ReportingFixture(new ChatController({ hydrateFrom: JSON.parse(JSON.stringify(live.chat.serialize())) }));
  activity(reopened, 'read-a-start', 'browser:read:Running');
  activity(reopened, 'artifact-a', 'artifact-opened');
  expect(rows(reopened)).toEqual(expected);
  expect(reopened.chat.messages.value.map(message => message.id)).toEqual(live.chat.messages.value.map(message => message.id));

  activity(live, 'artifact-a', 'artifact-opened', 'another-agent');
  activity(live, 'artifact-a', 'artifact-opened', 'fixture-agent', 'another-thread');
  expect(live.ctx.messages.filter(message => message.chatToolActivity === 'artifact-opened')
    .map(message => [message.channelId, message.threadId])).toEqual([
    ['fixture-agent', 'fixture-thread'], ['fixture-agent', 'fixture-thread'],
    ['another-agent', 'fixture-thread'], ['fixture-agent', 'another-thread'],
  ]);
});

// risk: formatter aliases replace the actual callable identity or captured payload on replay.
it('uses the recorded tool name and full payload through Detailed projection and reload', async() => {
  const live = new ReportingFixture();
  const calls = [
    ['git_status', { absolutePath: 'fixture-path' }],
    ['get_page_text', { tabId: 'fixture-tab' }],
    ['calendar_list', { calendar: 'fixture-calendar' }],
    ['browser_tab', { action: 'close', title: 'fixture-title' }],
    ['calendar_update', { title: 'fixture-event' }],
  ] as const;
  const output = 'x'.repeat(200_001) + '\nfixture-tail';
  calls.forEach(([toolName, args], index) => {
    const toolRunId = `format-${ index }`;
    live.emit('progress', { phase: 'tool_call', toolRunId, toolName, args });
    live.emit('progress', { phase: 'tool_result', toolRunId, success: true, result: 'fixture-result' });
    // Legacy producer formatters may omit inputs; exercise exact retained data
    // independently of those formatters, including a payload beyond the old renderer cap.
    const tool = live.chat.messages.value.findLast(message => message.kind === 'tool')!;
    live.chat.updateMessage(tool.id, { ...tool, input: JSON.stringify(args), output: index === 0 ? output : 'fixture-result' });
  });
  const reopened = new ReportingFixture(new ChatController({ hydrateFrom: JSON.parse(JSON.stringify(live.chat.serialize())) }));
  const projection = new DetailedTraceProjection();
  for (const fixture of [live, reopened]) {
    const messages = fixture.chat.messages.value;
    const standard = fixture.reporting.standardEntries(messages, 'info');
    const detailedEntries = fixture.reporting.entries(messages, 'debug');
    expect(fixture.reporting.standardEntries(messages, 'debug')).toEqual(standard);
    expect(detailedEntries.flatMap(row => row.kind === 'activity' ? [row.text] : [])).toEqual([
      'git_status · ok', 'get_page_text · ok', 'calendar_list · ok', 'browser_tab · ok', 'calendar_update · ok',
    ]);
    const raw = projection.project(messages, detailedEntries).flatMap(turn => turn.rows)
      .filter(row => row.kind === 'tool')
      .map(row => JSON.parse(row.payload!.serialize()));
    expect(raw.map(row => [row.tool, row.status])).toEqual(calls.map(([name]) => [name, 'ok']));
    raw.forEach((row, index) => {
      expect(JSON.parse(row.input)).toEqual(calls[index][1]);
      expect(row.output).toBe(index === 0 ? output : 'fixture-result');
    });
  }
});


// risk: duplicate or stale live indicators — every reporting level shows exactly one tail indicator (the typing
// bubble, never the legacy waiting row beside it), and the waiting row never returns once work arrives.
it.each(['thinking', 'tool', 'subagent'] as const)('ends the wait on %s work at both levels', async(kind) => {
  const fixture = new ReportingFixture();
  const userId = asMessageId('waiting-user');
  const createdAt = Date.now();
  fixture.chat.appendMessage({ id: userId, kind: 'user', text: 'Start', createdAt });
  fixture.chat.transitionRun({ type: 'send', messageId: userId });
  const wrapper = fixture.mount('info');
  const waiting = () => wrapper.find('.chat-turn.waiting').exists();
  const bubble = () => wrapper.findAll('.typing-indicator').length;
  expect(bubble()).toBe(1);
  expect(waiting()).toBe(false);
  await wrapper.setProps({ reportingLevel: 'debug' });
  expect(bubble()).toBe(1);
  expect(waiting()).toBe(false);

  const base = { id: asMessageId('work'), createdAt: createdAt + 1 };
  fixture.chat.appendMessage(kind === 'thinking'
    ? { ...base, kind, thoughts: ['Working'], startedAt: base.createdAt, completed: false }
    : kind === 'tool'
      ? { ...base, kind, tool: 'exec', desc: '', status: 'running' }
      : { ...base, kind, name: 'Worker', desc: 'Working', status: 'running', steps: [] });
  await flushPromises();
  expect(fixture.chat.isRunning.value).toBe(true);
  expect(waiting()).toBe(false);
  expect(bubble()).toBe(1);
  await wrapper.setProps({ reportingLevel: 'info' });
  expect(waiting()).toBe(false);
  expect(bubble()).toBe(1);
});

// risk: missing live feedback — a remote/mobile-driven run shows the typing bubble although the local run is idle.
it('shows the typing bubble for a remote run at Standard and Detailed and hides it when the run ends', async() => {
  const fixture = new ReportingFixture();
  fixture.chat.appendMessage({ id: asMessageId('remote-user'), kind: 'user', text: 'Start on my phone', createdAt: Date.now() });
  const wrapper = fixture.mount('info');
  const bubble = () => wrapper.findAll('.typing-indicator').length;
  expect(bubble()).toBe(0);

  fixture.chat.remoteRunning.value = true;
  await flushPromises();
  expect(fixture.chat.isRunning.value).toBe(false);
  expect(bubble()).toBe(1);
  await wrapper.setProps({ reportingLevel: 'debug' });
  expect(bubble()).toBe(1);

  fixture.chat.remoteRunning.value = false;
  await flushPromises();
  expect(bubble()).toBe(0);
});

// risk: closed retained tool payloads consume CPU on every projection; open rows must show full current data.
it('serializes a tool only on disclosure, caches it across re-projections and refreshes changed data', async() => {
  const fixture = new ReportingFixture();
  const serialize = vi.spyOn(TracePayloadSerializer.prototype, 'serialize');
  onTestFinished(() => serialize.mockRestore());
  const serializedTools = () => serialize.mock.calls.filter(([value]) => value && typeof value === 'object' && 'tool' in value);
  const tool = { id: asMessageId('lazy-tool'), createdAt: 1, kind: 'tool', tool: 'exec', desc: '',
    status: 'running', input: 'head\n' + 'x'.repeat(50_000) + 'input-tail' } as const;
  fixture.chat.appendMessage(tool);
  const wrapper = fixture.mount('debug');
  const row = () => wrapper.get('li.dtr-row[data-kind="tool"]');
  const toggle = () => row().get('button').trigger('click');
  expect(serializedTools()).toHaveLength(0);

  await toggle();
  expect(JSON.parse(row().get('pre').text()).input).toBe(tool.input);
  expect(serializedTools()).toHaveLength(1);
  await toggle();
  fixture.chat.appendMessage({ id: asMessageId('more-work'), kind: 'thinking', createdAt: 2,
    thoughts: ['Still working'], startedAt: 2, completed: false });
  await flushPromises();
  await toggle();
  expect(serializedTools()).toHaveLength(1);

  const output = 'x'.repeat(50_000) + 'output-tail';
  fixture.chat.updateMessage(tool.id, { ...tool, status: 'ok', output });
  await flushPromises();
  expect(JSON.parse(row().get('pre').text()).output).toBe(output);
  expect(serializedTools()).toHaveLength(2);
});


// risk: stale elapsed work time or a live timer left behind after work pauses or the row unmounts.
it('ticks only a mounted working sub-agent and stops ticking when it settles', async() => {
  vi.useFakeTimers();
  const startTicker = vi.spyOn(globalThis, 'setInterval');
  const stopTicker = vi.spyOn(globalThis, 'clearInterval');
  try {
    vi.setSystemTime(new Date(10_000));
    const fixture = new ReportingFixture();
    const agent = { id: asMessageId('ticking-agent'), kind: 'subagent', createdAt: 9_000,
      name: 'Worker', desc: 'Working', status: 'running', steps: [] } as const;
    fixture.chat.appendMessage({ ...agent, steps: [] });
    const wrapper = fixture.mount('info');
    const baseline = startTicker.mock.calls.length;
    await wrapper.setProps({ reportingLevel: 'debug' });
    const elapsed = () => wrapper.get('li.dtr-row .dtr-dur').text();
    expect(elapsed()).toBe('1s');
    expect(startTicker).toHaveBeenCalledTimes(baseline + 1);
    vi.advanceTimersByTime(1_000);
    await wrapper.vm.$nextTick();
    expect(elapsed()).toBe('2s');
    const firstTicker = startTicker.mock.results.at(-1)?.value;
    await wrapper.setProps({ reportingLevel: 'info' });
    expect(stopTicker).toHaveBeenCalledWith(firstTicker);
    await wrapper.setProps({ reportingLevel: 'debug' });
    expect(startTicker).toHaveBeenCalledTimes(baseline + 2);
    const secondTicker = startTicker.mock.results.at(-1)?.value;
    fixture.chat.updateMessage(agent.id, { status: 'done' });
    await wrapper.vm.$nextTick();
    expect(stopTicker).toHaveBeenCalledWith(secondTicker);
    const settled = elapsed();
    vi.advanceTimersByTime(3_000);
    await wrapper.vm.$nextTick();
    expect(elapsed()).toBe(settled);
  } finally {
    startTicker.mockRestore();
    stopTicker.mockRestore();
    vi.useRealTimers();
  }
});

// risk: jump-to cannot reach Detailed-only thought, running-tool, or sub-agent events.
it('jumps to detailed trace rows by their source message ids', async() => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const fixture = new ReportingFixture();
  fixture.chat.appendMessage({ id: asMessageId('jump-user'), kind: 'user', createdAt: 10, text: 'inspect' });
  fixture.chat.appendMessage({ id: asMessageId('jump-thought'), kind: 'thinking', createdAt: 20, startedAt: 20,
    completed: false, thoughts: ['Thinking'] });
  fixture.chat.appendMessage({ id: asMessageId('jump-tool'), kind: 'tool', createdAt: 30,
    tool: 'Shell', recordedToolName: 'exec', desc: 'Running', status: 'running', input: 'echo fixture' });
  fixture.chat.appendMessage({ id: asMessageId('jump-launch'), kind: 'subagent_exchange', createdAt: 40,
    direction: 'to_agent', jobId: 'jump-job', taskIndex: 0, conversationId: 'jump-child', agentId: 'worker',
    label: 'Worker', summary: 'Started', detail: 'Full brief', status: 'running' });
  const wrapper = fixture.mount('debug');
  document.body.append(wrapper.element);
  await flushPromises();
  const thought = wrapper.get('li.dtr-row[data-kind="thought"]').element as HTMLElement;
  const tool = wrapper.get('li.dtr-row[data-kind="tool"]').element as HTMLElement;
  const handoff = wrapper.get('li.dtr-row[data-kind="handoff"]').element as HTMLElement;
  thought.scrollIntoView = vi.fn();
  tool.scrollIntoView = vi.fn();
  handoff.scrollIntoView = vi.fn();
  const jump = (messageId: string) => window.dispatchEvent(new CustomEvent('chat:jump-to-message', { detail: { messageId } }));

  jump('jump-thought');
  jump('jump-tool');
  jump('jump-launch');
  await flushPromises();

  expect(thought.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
  expect(tool.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
  expect(handoff.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
});

// risk: a trace row's source alias steals the reply card's jump target or deletes it when unmounted.
it('keeps the reply card as the jump target when its trace row shares the source message', async() => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const fixture = new ReportingFixture();
  const replyId = asMessageId('reply-with-trace');
  const marker = `⟦SULLA_A2A:${ Buffer.from(JSON.stringify({
    id: 'outgoing-1', to: 'worker', targetId: 'job-1', body: 'inspect', status: 'sent',
  })).toString('base64url') }⟧`;
  fixture.chat.appendMessage({ id: asMessageId('reply-user'), kind: 'user', createdAt: 10, text: 'inspect' });
  fixture.chat.appendMessage({ id: replyId, kind: 'sulla', createdAt: 20, text: `Delegating. ${marker}` });
  const wrapper = fixture.mount('debug');
  document.body.append(wrapper.element);
  await flushPromises();
  const reply = wrapper.get('.dtr-message[data-kind="sulla"]').element as HTMLElement;
  const trace = wrapper.get('li.dtr-row[data-kind="activity"]').element as HTMLElement;
  reply.scrollIntoView = vi.fn();
  trace.scrollIntoView = vi.fn();

  window.dispatchEvent(new CustomEvent('chat:jump-to-message', { detail: { messageId: replyId } }));
  await flushPromises();

  expect(reply.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
  expect(trace.scrollIntoView).not.toHaveBeenCalled();
});

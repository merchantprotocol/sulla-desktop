// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

/**
 * Every request waiting on Jonathon is an answerable card in the chat it
 * belongs to AND a row in Decide, and settling either settles the other.
 *
 * One case per kind × requester × direction, through the real code path:
 *   producer (ask_user_question, workflow input, tool-approval gate, Files publish)
 *   → real DecisionService (Decide row + card outbox, DecisionCardTargetResolver)
 *   → the delivered websocket card → real MessageDispatcher + PersonaAdapter mapping
 *   → the real Transcript/MessageRouter of the chat tab that shows it, with the
 *     real ChatDecisions store reading the same DecisionService over IPC
 *   → answered in the card, or on Decide through DecideAnswerPanelController.
 * Only Postgres is replaced, by an in-memory store that mirrors its queries.
 */

import '../../Support/TestHomeEnv';

import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, defineComponent, h, provide, ref } from 'vue';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, ipcMain: { handle: vi.fn(), on: vi.fn() }, safeStorage: {} };
});
const live = vi.hoisted(() => ({ service: undefined as any }));
// Producers import the process-wide DecisionService; route them to this spec's real instance.
vi.mock('@pkg/agent/services/DecisionService', async(importOriginal) => {
  const actual = await importOriginal<typeof import('@pkg/agent/services/DecisionService')>();
  const decisionService = new Proxy({}, { get: (_target, key) => {
    const value = live.service?.[key];
    return typeof value === 'function' ? value.bind(live.service) : value;
  } });
  return { ...actual, decisionService };
});
vi.mock('@pkg/agent/tools/toolRuntime', () => ({ toolRuntime: {
  publishApprovalCoordinator: { start: () => undefined },
  publishApprovalRouter:      { requester: async() => undefined },
} }));
const ipc = vi.hoisted(() => ({
  handle: undefined as undefined | ((channel: string, ...args: any[]) => Promise<unknown>),
  listeners: new Map<string, Set<(event: unknown, payload: unknown) => void>>(),
}));
vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: (channel: string, ...args: any[]) => ipc.handle ? ipc.handle(channel, ...args) : Promise.resolve(undefined),
    send: vi.fn(),
    sendSync: vi.fn(),
    on: (channel: string, listener: (event: unknown, payload: unknown) => void) => {
      if (!ipc.listeners.has(channel)) ipc.listeners.set(channel, new Set());
      ipc.listeners.get(channel)!.add(listener);
    },
    removeListener: (channel: string, listener: (event: unknown, payload: unknown) => void) => { ipc.listeners.get(channel)?.delete(listener) },
  },
}));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

import { DecisionService } from '@pkg/agent/services/DecisionService';
import { DecisionAnswerDelivery } from '@pkg/agent/services/DecisionAnswerDelivery';
import { DecisionChatCardWriter, type DecisionCardOutbox } from '@pkg/agent/services/DecisionChatCardWriter';
import type { DecisionCardBackfillStore } from '@pkg/agent/services/DecisionCardBackfill';
import type { DecisionChatCard } from '@pkg/agent/services/DecisionChatCard';
import { LateDecisionAnswerHandler } from '@pkg/agent/services/LateDecisionAnswerHandler';
import { AskUserQuestionWorker } from '@pkg/agent/tools/meta/ask_user_question';
import { BaseTool } from '@pkg/agent/tools/base';
import { toolDecisionPort, UnavailableToolDecisionPort } from '@pkg/agent/tools/toolDecisionPort';
import { FilesRequestPublishWorker } from '@pkg/agent/tools/files/request_publish';
import { PublishApprovalRouter } from '@pkg/agent/tools/files/PublishApprovalRouter';
import { WorkflowHumanInputRequester } from '@pkg/agent/workflow/WorkflowHumanInputRequester';
import { createMessageDispatcher } from '@pkg/agent/database/models/MessageDispatcher';
import type { ChatMessage } from '@pkg/agent/database/registry/AgentPersonaRegistry';
import InlineTextPreview from '@pkg/pages/chat/components/files/inline/InlineTextPreview.vue';
import Transcript from '@pkg/pages/chat/components/transcript/Transcript.vue';
import ToolApproval from '@pkg/pages/chat/components/tool/ToolApproval.vue';
import ToolQuestion from '@pkg/pages/chat/components/tool/ToolQuestion.vue';
import ToolTask from '@pkg/pages/chat/components/tool/ToolTask.vue';
import { ChatDecisions } from '@pkg/pages/chat/composables/useChatDecisions';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import { ChatDecisionScope, type ChatDecisionScopeInput } from '@pkg/pages/chat/decisions/ChatDecisionScope';
import { DecideAnswerPanelController } from '@pkg/pages/chat/decisions/DecideAnswerPanelController';
import type { ReportingLevel } from '@pkg/pages/chat/models/ReportingLevel';
import { PersonaAdapter } from '@pkg/pages/chat/services/PersonaAdapter';
import type { AgentJobTaskTarget } from '@pkg/agent/database/models/AgentJobMessagingModel';
import { MCPServerHost } from '@pkg/main/MCPServerHost';
import type { DecisionRecord, DecisionResponse } from '@pkg/shared/decisions';

const DESKTOP = 'sulla-desktop';

/** A thread in the job tree: a delegated task, its parent, and whether the human sees it in a tab. */
interface JobThread { parent: string; visible: boolean; channel: string; jobId: string; label: string }

/** human_decisions + decision_chat_cards + agent_jobs, mirroring the repository queries the service uses. */
class InMemoryDecisionDatabase {
  readonly rows = new Map<string, DecisionRecord>();
  readonly cards = new Map<string, DecisionChatCard & { delivered: boolean }>();
  readonly jobs = new Map<string, JobThread>();
  /** Answers handed to a delegated asker's job mailbox. */
  readonly mailbox: { jobId: string; taskIndex: number; body: string }[] = [];

  readonly decisions = {
    insert: async(record: DecisionRecord, _session: string, card: DecisionChatCard) => {
      if (card.decisionId !== record.id || this.rows.has(record.id)) throw new Error('A decision is saved once, with its own card.');
      this.rows.set(record.id, structuredClone(record));
      this.cards.set(record.id, { ...structuredClone(card), delivered: false });
    },
    settle: async(id: string, status: DecisionRecord['status'], next: DecisionRecord) => this.transition(id, { ...next, status }),
    settleDurablePublish: async(id: string, status: DecisionRecord['status'], next: DecisionRecord) => this.transition(id, { ...next, status }),
    expirePending: async(id: string) => this.transition(id, { ...this.rows.get(id)!, status: 'expired' }) ? this.rows.get(id) : undefined,
    expireUnavailableApprovals: async() => [],
    listRecent: async() => [...this.rows.values()].map(row => structuredClone(row)),
  };

  readonly pending = {
    ancestry: async(threadId: string) => {
      const chain = [threadId];
      for (let job = this.jobs.get(threadId); job; job = this.jobs.get(job.parent)) chain.push(job.parent);
      return chain;
    },
    openPublishApprovalsForFile: async(fileId: string) => [...this.rows.values()]
      .filter(row => {
        const payload = row.payload ?? {};
        const publishRequestId = payload.filesPublishRequestId;
        const stillOpen = ['pending', 'deferred'].includes(row.status) ||
          (row.status === 'approved' && payload.publishApprovalStatus === 'failed');
        return stillOpen && row.kind === 'approval' && typeof publishRequestId === 'string' && publishRequestId.length > 0 &&
          payload.fileId === fileId;
      })
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
      .map(row => structuredClone(row)),
    cardHop: async(threadId: string) => {
      const job = this.jobs.get(threadId);
      return job ? { visible: job.visible, parentThreadId: job.parent, parentChannel: this.jobs.get(job.parent)?.channel ?? DESKTOP } : null;
    },
    taskForThread: async(threadId: string): Promise<AgentJobTaskTarget | null> => {
      const job = this.jobs.get(threadId);
      return job ? { jobId: job.jobId, jobStatus: 'running', taskIndex: 0, taskStatus: 'running', threadId, parentChannel: DESKTOP,
        parentThreadId: job.parent, label: job.label, agentId: job.label } as AgentJobTaskTarget : null;
    },
    findOpenQuestion: async() => undefined,
    findById: async(id: string) => structuredClone(this.rows.get(id)),
    findApproval: async() => undefined,
    findConversation: async(id: string) => ({ id }),
    preserveAncestry: async() => undefined,
    expireOpenDecisions: async() => [],
    openRoutedQuestions: async() => [],
    listForConversation: async(conversationId: string) => {
      const subtree = this.subtree(conversationId);
      return [...this.rows.values()].filter(row => subtree.has(row.conversationId) || row.relatedConversationIds?.includes(conversationId))
        .map(row => structuredClone(row));
    },
    listTranscriptDecisions: async(conversationId: string, ids: string[]) => [...this.rows.values()]
      .filter(row => ids.includes(row.id) && (row.conversationId === conversationId || row.relatedConversationIds?.includes(conversationId)))
      .map(row => structuredClone(row)),
    listDescendantTranscriptHistory: async() => [],
    dismiss: async() => undefined,
    queueLateAnswer: async(record: DecisionRecord, answers: DecisionRecord['answers']) => this.answer(record, answers),
    recordJobAnswer: async(record: DecisionRecord, answers: DecisionRecord['answers']) => this.answer(record, answers),
    markJobAnswerDelivered: async(id: string) => {
      const row = this.rows.get(id);
      if (!row || row.answerDelivery !== 'queued') return false;
      this.rows.set(id, { ...row, answerDelivery: 'delivered' });
      return true;
    },
    markJobAnswerUnavailable: async() => undefined,
  };

  readonly outbox: DecisionCardOutbox = {
    undelivered: async(threadId?: string) => [...this.cards.values()].filter(card => !card.delivered && (!threadId || card.threadId === threadId)),
    markDelivered: async(id: string) => { const card = this.cards.get(id); if (!card || card.delivered) return false; card.delivered = true; return true },
    recordFailedAttempt: async() => undefined,
  };

  readonly backfill: DecisionCardBackfillStore = { liveWithoutCard: async() => [], addMissing: async() => false };

  private subtree(root: string): Set<string> {
    const threads = new Set([root]);
    for (let grew = true; grew;) {
      grew = false;
      for (const [thread, job] of this.jobs) if (threads.has(job.parent) && !threads.has(thread)) { threads.add(thread); grew = true }
    }
    return threads;
  }

  private answer(record: DecisionRecord, answers: DecisionRecord['answers']): DecisionRecord | undefined {
    const row = this.rows.get(record.id);
    if (!row || row.attention === 'answered' || !['pending', 'deferred', 'expired'].includes(row.status)) return undefined;
    const next: DecisionRecord = { ...row, status: 'answered', attention: 'answered', answers, answeredBy: record.answeredBy ?? { kind: 'human' }, answerDelivery: 'queued' };
    this.rows.set(record.id, next);
    return structuredClone(next);
  }

  private transition(id: string, next: DecisionRecord): boolean {
    const row = this.rows.get(id);
    if (!row || !['pending', 'deferred'].includes(row.status)) return false;
    this.rows.set(id, structuredClone(next));
    return true;
  }
}

/** The desktop: one real DecisionService, its websocket bus, and the IPC bridge both chat tabs and Decide use. */
class Desktop {
  readonly db = new InMemoryDecisionDatabase();
  /** Every websocket message the card writer sent: { channel, message }. */
  readonly sent: { channel: string; message: any }[] = [];
  /** The durable answer-wake event sent after a human reply is saved. */
  readonly answerNotifications: { channel: string; message: { type: string; id?: string; data: Record<string, unknown> } }[] = [];
  readonly fileVersionReads: { fileId?: string; versionId?: string }[] = [];
  readonly service: DecisionService;
  private readonly unsubscribe: () => void;

  constructor() {
    const writer = new DecisionChatCardWriter(this.db.outbox, async() => ({
      send: async(channel: string, message: unknown) => { this.sent.push({ channel, message }); return true },
    }));
    const lateAnswers = new LateDecisionAnswerHandler(this.db.pending as any, { find: async(id: string) => ({ id }) }, {
      send: async(channel, message) => { this.answerNotifications.push({ channel, message }); return true },
    },
      { send: async(jobId: string, taskIndex: number, body: string) => { this.db.mailbox.push({ jobId, taskIndex, body }); return true } });
    this.service = new DecisionService(lateAnswers, {
      decisions:         this.db.decisions as any,
      pendingDecisions:  this.db.pending as any,
      parentFyiNotifier: { notify: async() => undefined } as any,
      askerWaiter:       { park: async() => {}, parkQuestionAsker: async() => false },
      // Agent-first routing is a separate policy; these requests wait on the human.
      routeResolver:     { resolve: async() => [] } as any,
      cardWriter:        writer,
      cardBackfillStore: this.db.backfill,
    });
    // main/sullaApprovalEvents: every decision change is broadcast to the renderer windows.
    this.unsubscribe = this.service.subscribe(record => {
      for (const listener of ipc.listeners.get('decisions:changed') ?? []) listener(undefined, structuredClone(record));
    });
    ipc.handle = (channel, ...args) => this.invoke(channel, ...args);
    live.service = this.service;
  }

  /** main/sullaApprovalEvents' handlers, called with what the renderer sends. */
  private async invoke(channel: string, ...args: any[]): Promise<unknown> {
    const clone = <T>(value: T) => structuredClone(value);
    if (channel === 'decisions:conversation') return clone(await this.service.listForConversation(args[0], args[1]));
    if (channel === 'decisions:transcript') return clone(await this.service.listTranscriptDecisions(args[0], args[1]));
    if (channel === 'decisions:transcript-history') return clone(await this.service.listTranscriptHistory(args[0]));
    if (channel === 'decisions:resolve') return clone(await this.service.resolve(args[0] as DecisionResponse, { kind: 'human' }));
    if (channel === 'decisions:dismiss') return clone(await this.service.dismiss(args[0], args[1]));
    if (channel === 'decisions:list') return clone(await this.service.list());
    if (channel === 'sulla-files:metadata') return { id: 'file-1', path: 'Use Cases/skills/matrix/SKILL.md' };
    if (channel === 'sulla-files:history') return [{ id: 'version-1', deleted: false }];
    if (channel === 'files-ui:reference-content') {
      const request = args[0] as { fileId?: string; versionId?: string } | undefined;
      this.fileVersionReads.push({ fileId: request?.fileId, versionId: request?.versionId });
      if (request?.fileId !== 'file-1' || request.versionId !== 'version-1') return undefined;
      return { mime: 'text/markdown', data: Array.from(new TextEncoder().encode('# Matrix draft\n\nA real, loadable Files version.\n')) };
    }
    return undefined;
  }

  dispose(): void {
    this.unsubscribe();
    ipc.handle = undefined;
    live.service = undefined;
  }

  /** The one Decide row for the request (what the Decide page lists). */
  async decideRow(): Promise<DecisionRecord> {
    const rows = await this.service.list();
    expect(rows).toHaveLength(1);
    return rows[0];
  }
}

/**
 * One chat tab as ChatPage builds it: its controller, the persona's websocket
 * intake on the desktop channel, the decision scope, the decision store, and
 * the Transcript at a reporting level.
 */
class ChatTab {
  readonly controller = new ChatController();
  private readonly ctx = {
    messages: ref<ChatMessage[]>([]).value, graphRunning: ref(false),
    currentActivity: ref(''), toolRunIdToMessageId: new Map(), registry: { setLoading() {} },
  };

  private readonly dispatcher = createMessageDispatcher();
  private readonly adapter = Object.create(PersonaAdapter.prototype);
  private readonly scope = new ChatDecisionScope();
  wrapper?: VueWrapper;

  constructor(readonly threadId: string, private readonly input: ChatDecisionScopeInput = {}) {
    this.controller.setBackendThreadId(threadId);
    Object.assign(this.adapter, {
      controller: this.controller, ci: { messages: ref(this.ctx.messages), graphRunning: this.ctx.graphRunning, threadId: ref(threadId) },
      seen: new Set(), seenRunning: new Set(), optimisticUserMessages: new Map(), pendingA2aStatuses: new Map(),
      firstSeenAt: new Map(), firstCompletedAt: new Map(), lastMappedHash: new Map(), lastRawSignature: new Map(),
      persistentArtifacts: new Set(), decisionStatus: new Map(), decisionExpiry: new Map(),
      voiceTranscriptTagger: { userText: (text: string) => text },
    });
  }

  /** AgentPersonaModel: a chat tab listens on the desktop channel and keeps only its own thread. */
  receive(channel: string, message: any): void {
    if (channel !== DESKTOP || message?.data?.thread_id !== this.threadId) return;
    this.dispatcher.dispatch(this.ctx as any, channel, this.threadId, message);
    this.adapter.syncMessages();
  }

  mount(level: ReportingLevel = 'info'): VueWrapper {
    const { controller, scope, input } = this;
    const thread = ref<string | undefined>(this.threadId);
    if (!Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')) {
      Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value() {} });
    }
    this.wrapper = mount(defineComponent({
      setup() {
        const answersInline = computed(() => scope.answersInline(input));
        const ids = computed(() => scope.transcriptDecisionIds(controller.messages.value, answersInline.value));
        provide(ChatControllerKey, controller);
        provide('chat:main-decision-transcript', answersInline);
        provide('chat:activity-context', { backendThreadId: thread });
        ChatDecisions.provide(thread, ids, answersInline);
        return () => h(Transcript, { reportingLevel: level });
      },
    }));
    return this.wrapper;
  }

  /** The request cards this chat shows for a decision id. */
  cards(id: string) {
    const all = [
      ...this.wrapper!.findAllComponents(ToolTask), ...this.wrapper!.findAllComponents(ToolQuestion), ...this.wrapper!.findAllComponents(ToolApproval),
    ];
    return all.filter(card => {
      const msg = card.props('msg') as any;
      return (msg.questionId ?? msg.approvalId) === id;
    });
  }

  dispose(): void {
    this.wrapper?.unmount();
    this.controller.dispose();
  }
}

class GatedTool extends BaseTool {
  name = 'matrix_write_tool';
  description = 'test tool';
  schemaDef = {};
  metadata = { category: 'matrix', operationTypes: ['update'] } as any;
  protected async _validatedCall() { return { successBoolean: true, responseString: 'ran' } }
}

class PublishHarness extends FilesRequestPublishWorker {
  constructor(service: DecisionService, metadata: Record<string, unknown>) {
    super({ start: () => undefined } as any, service, new PublishApprovalRouter({ taskForThread: async() => null }));
    (this as any).state = { metadata };
    this.metadata.category = 'files';
    this.sendChatMessage = vi.fn(async() => true);
  }

  protected override async containerJson<T>(apiPath: string): Promise<T> {
    if (apiPath.includes('publish-request')) return { id: 'files-request-1' } as T;
    return { file: { path: 'Use Cases/skills/matrix/SKILL.md' }, content_base64: '' } as T;
  }

  run() { return this._validatedCall({ file_id: 'file-1', version_id: 'version-1' }) }
}

// ─── The matrix ──────────────────────────────────────────────────────────

interface Requester {
  name: string;
  /** The thread that asks. */
  asker: string;
  /** The chat tab that must show the card. */
  cardChat: 'root' | 'tab';
}

const REQUESTERS: Requester[] = [
  { name: 'own agent in the root chat', asker: 'root', cardChat: 'root' },
  { name: 'hidden sub-agent with a visible root', asker: 'worker-under-root', cardChat: 'root' },
  { name: 'hidden sub-agent under a visible agent tab', asker: 'worker-under-tab', cardChat: 'tab' },
];

type CardComponent = typeof ToolQuestion | typeof ToolTask | typeof ToolApproval;

interface Kind {
  name: string;
  component: CardComponent;
  /** Starts the request from `asker`; resolves when the producer returns (an approval returns once it is decided). */
  ask(desktop: Desktop, asker: string): Promise<unknown>;
  /** Answer from the chat card. */
  answerInChat(card: VueWrapper<any>): Promise<void>;
  /** Answer from Decide. */
  answerInDecide(decide: DecideAnswerPanelController, record: DecisionRecord): Promise<boolean>;
  /** The settled Decide row. */
  settled: Partial<DecisionRecord>;
  /** The card is open for an answer. */
  open(card: VueWrapper<any>): boolean;
}

function askWorker(threadId: string): AskUserQuestionWorker {
  const worker = new AskUserQuestionWorker();
  worker.setState({ metadata: { threadId, wsChannel: DESKTOP } } as any);
  worker.sendChatMessage = vi.fn(async() => true);
  return worker;
}

const questionOpen = (card: VueWrapper<any>) => card.find('.qc-submit').exists();
const answerFreeText = async(card: VueWrapper<any>, text: string) => {
  await card.get('.qc-other').setValue(text);
  await card.get('.qc-submit').trigger('click');
};

const KINDS: Kind[] = [
  {
    name: 'option question', component: ToolQuestion,
    ask: (_desktop, asker) => askWorker(asker).call({ questions: [{ question: 'Pick a color?', options: [{ label: 'Blue' }, { label: 'Green' }] }] }),
    answerInChat: async card => {
      await card.findAll('.qc-option[role=radio]')[0].trigger('click');
      await card.get('.qc-submit').trigger('click');
    },
    answerInDecide: (decide, record) => { decide.select(record, 0, 'Blue', false); return decide.submit(record, 'answered') },
    settled: { status: 'answered', attention: 'answered', answers: [{ question: 'Pick a color?', selected: ['Blue'] }] },
    open: questionOpen,
  },
  {
    name: 'open-text question (ask_user_question freeText)', component: ToolQuestion,
    ask: (_desktop, asker) => askWorker(asker).call({ questions: [{ question: 'Which staging URL?', freeText: true }] }),
    answerInChat: card => answerFreeText(card, 'https://staging.example.test'),
    answerInDecide: (decide, record) => { decide.setNote(record, 0, 'https://staging.example.test'); return decide.submit(record, 'answered') },
    settled: { status: 'answered', attention: 'answered', answers: [{ question: 'Which staging URL?', selected: ['https://staging.example.test'] }] },
    open: questionOpen,
  },
  {
    name: 'workflow open-text question', component: ToolQuestion,
    ask: (_desktop, asker) => new WorkflowHumanInputRequester().ask({ conversationId: asker, channel: DESKTOP, reason: 'user-input', nodeId: 'n1', nodeLabel: 'Collect URL', prompt: 'Which region?' }),
    answerInChat: card => answerFreeText(card, 'EU'),
    answerInDecide: (decide, record) => { decide.setNote(record, 0, 'EU'); return decide.submit(record, 'answered') },
    settled: { status: 'answered', attention: 'answered' },
    open: questionOpen,
  },
  {
    name: 'human task (task:true)', component: ToolTask,
    ask: (_desktop, asker) => askWorker(asker).call({ questions: [{ question: 'Sign in to the vault', task: true, command: 'sulla login' }] }),
    answerInChat: async card => { await card.get('.tk-pri').trigger('click') },
    answerInDecide: (decide, record) => { decide.select(record, 0, 'Done', false); return decide.submit(record, 'answered') },
    settled: { status: 'answered', attention: 'answered', answers: [{ question: 'Sign in to the vault', selected: ['Done'] }] },
    open: card => card.find('footer').exists(),
  },
  {
    name: 'tool approval', component: ToolApproval,
    ask: (desktop, asker) => {
      toolDecisionPort.register({ requiresApproval: async() => true, request: (input, timeout, signal) => desktop.service.request(input, timeout, signal) });
      const tool = new GatedTool();
      tool.setState({ metadata: { threadId: asker, wsChannel: DESKTOP } } as any);
      tool.sendChatMessage = vi.fn(async() => true);
      return tool.call({});
    },
    answerInChat: async card => { await card.get('button.approve').trigger('click') },
    answerInDecide: (decide, record) => decide.submit(record, 'approved'),
    settled: { status: 'approved', attention: 'answered' },
    open: card => card.find('button.approve').exists(),
  },
  {
    name: 'Files publish approval', component: ToolApproval,
    ask: (desktop, asker) => new PublishHarness(desktop.service, { threadId: asker, wsChannel: DESKTOP }).run(),
    answerInChat: async card => { await card.get('button.pa-btn[data-primary]').trigger('click') },
    answerInDecide: (decide, record) => decide.submit(record, 'approved'),
    settled: { status: 'approved', attention: 'answered' },
    open: card => {
      const approve = card.find('button.pa-btn[data-primary]');
      return approve.exists()
        && approve.attributes('disabled') === undefined
        && approve.attributes('aria-disabled') !== 'true';
    },
  },
];

/** One desktop with a root chat, a visible agent tab under it, and a hidden worker under each. */
class MatrixWorld {
  readonly desktop = new Desktop();
  readonly root = new ChatTab('root');
  // ChatPage's props for a visible agent tab opened by spawn_agent (BrowserTab → ChatPage).
  readonly tab = new ChatTab('tab', { agentTabThreadId: 'tab', initialAgentId: 'delivery-lead' });

  constructor() {
    const jobs = this.desktop.db.jobs;
    jobs.set('tab', { parent: 'root', visible: true, channel: DESKTOP, jobId: 'job-tab', label: 'Delivery lead' });
    jobs.set('worker-under-root', { parent: 'root', visible: false, channel: 'opus-worker', jobId: 'job-root-worker', label: 'opus-worker' });
    jobs.set('worker-under-tab', { parent: 'tab', visible: false, channel: 'codex-worker', jobId: 'job-tab-worker', label: 'codex-worker' });
  }

  chat(name: Requester['cardChat']): ChatTab { return name === 'root' ? this.root : this.tab }
  other(name: Requester['cardChat']): ChatTab { return name === 'root' ? this.tab : this.root }

  /** Hand every card the writer sent to both chat tabs, as the desktop websocket would. */
  deliver(): void {
    for (const { channel, message } of this.desktop.sent.splice(0)) {
      this.root.receive(channel, message);
      this.tab.receive(channel, message);
    }
  }

  async settle(): Promise<void> {
    for (let i = 0; i < 4; i++) {
      await flushPromises();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    this.deliver();
    await flushPromises();
  }

  dispose(): void {
    this.root.dispose();
    this.tab.dispose();
    this.desktop.dispose();
  }
}

let world: MatrixWorld;

beforeEach(() => { world = new MatrixWorld() });
afterEach(() => {
  world.dispose();
  toolDecisionPort.register(new UnavailableToolDecisionPort());
  ipc.listeners.clear();
});

/** Ask, then prove: one Decide row, and exactly one open card, in the right chat and nowhere else. */
async function askAndFindCard(kind: Kind, requester: Requester, level: ReportingLevel = 'info') {
  const chat = world.chat(requester.cardChat);
  const other = world.other(requester.cardChat);
  chat.mount(level);
  other.mount(level);
  const asked = kind.ask(world.desktop, requester.asker);
  await world.settle();

  const row = await world.desktop.decideRow();
  expect(row).toMatchObject({ conversationId: requester.asker, status: 'pending', cardConversationId: requester.cardChat });
  expect(world.desktop.db.cards.get(row.id)).toMatchObject({ threadId: requester.cardChat, channel: DESKTOP, delivered: true });

  await chat.wrapper!.vm.$nextTick();
  // Settle the lazy card import before flushing its exact-version Files IPC reads.
  await vi.dynamicImportSettled();
  await chat.wrapper!.vm.$nextTick();
  await flushPromises();
  await chat.wrapper!.vm.$nextTick();
  const cards = chat.cards(row.id);
  expect(cards).toHaveLength(1);
  expect(chat.wrapper!.findAllComponents(kind.component as any).some(card => card.element === cards[0].element)).toBe(true);
  if (kind.name === 'Files publish approval') {
    // The card can reload or remount; every read must still name the exact requested version.
    expect(world.desktop.fileVersionReads.length).toBeGreaterThan(0);
    expect(world.desktop.fileVersionReads.every(read => read.fileId === 'file-1' && read.versionId === 'version-1')).toBe(true);
    const preview = cards[0].findComponent(InlineTextPreview);
    expect(preview.exists()).toBe(true);
    expect(preview.props('kind')).toBe('markdown');
    expect(preview.props('content')).toBe('# Matrix draft\n\nA real, loadable Files version.\n');
  }
  expect(kind.open(cards[0])).toBe(true);
  expect(other.cards(row.id)).toHaveLength(0);
  return { chat, other, row, card: cards[0], asked };
}

describe('every request is an answerable chat card and a Decide row', () => {
  for (const kind of KINDS) {
    for (const requester of REQUESTERS) {
      it(`${ kind.name } from a ${ requester.name }: answering the chat card settles its Decide row`, async() => {
        // risk: data accuracy — a request answered in chat must settle the same Decide row exactly once, with no stale or second card.
        const { chat, row, card, asked } = await askAndFindCard(kind, requester);

        await kind.answerInChat(card);
        await world.settle();
        await asked;

        expect(world.desktop.db.rows.get(row.id)).toMatchObject(kind.settled);
        expect((await world.desktop.decideRow()).id).toBe(row.id);
        const [after] = chat.cards(row.id);
        expect(chat.cards(row.id)).toHaveLength(1);
        expect(kind.open(after)).toBe(false);
        // A delegated answer is durably queued and wakes the original thread once; BackendGraphWebSocketService drains that queue into the job inbox.
        if (requester.asker !== 'root' && kind.component !== ToolApproval) {
          const answer = world.desktop.db.rows.get(row.id)!;
          const notification = world.desktop.answerNotifications.filter(item => item.message.data.decisionId === row.id);
          const expectedJobId = requester.asker === 'worker-under-tab' ? 'job-tab-worker' : 'job-root-worker';

          expect(answer.answerDelivery).toBe('queued');
          expect(answer.payload).toMatchObject({ askerJobId: expectedJobId, askerTaskIndex: '0' });
          expect(notification).toHaveLength(1);
          expect(notification[0]).toMatchObject({
            channel: DESKTOP,
            message: { type: 'decision_answer_queued', id: DecisionAnswerDelivery.messageId(row.id), data: { decisionId: row.id } },
          });
        }
      });

      it(`${ kind.name } from a ${ requester.name }: settling on Decide settles the chat card live`, async() => {
        // risk: data accuracy — a request settled on Decide must not leave an open (stale) card in chat that invites a second answer.
        const { chat, row, asked } = await askAndFindCard(kind, requester);
        const decide = new DecideAnswerPanelController({ invoke: (channel, response) => ipc.handle!(channel, response) as any }, async() => undefined);

        await expect(kind.answerInDecide(decide, await world.desktop.decideRow())).resolves.toBe(true);
        await world.settle();
        await asked;

        expect(world.desktop.db.rows.get(row.id)).toMatchObject(kind.settled);
        const cards = chat.cards(row.id);
        expect(cards).toHaveLength(1);
        expect(kind.open(cards[0])).toBe(false);
        expect(decide.errorFor(row)).toBeUndefined();
      });
    }
  }
});

describe('request cards stay in Brief, Standard and Detailed', () => {
  const LEVELS: [string, ReportingLevel][] = [['Brief', 'fatal'], ['Standard', 'info'], ['Detailed', 'debug']];
  for (const kind of KINDS) {
    for (const [view, level] of LEVELS) {
      it(`shows an open ${ kind.name } card in ${ view }`, async() => {
        // risk: data accuracy — a request waiting on the human must be visible and answerable in every reporting view.
        const { card } = await askAndFindCard(kind, REQUESTERS[2], level);
        expect(kind.open(card)).toBe(true);
        await kind.answerInChat(card);
        await world.settle();
        expect((await world.desktop.decideRow()).status).not.toBe('pending');
      });
    }
  }
});

describe('a visible agent tab rebuilds its own request when the live card never reached it', () => {
  it('shows the tab agent\'s own question from its Decide row after a reload, and settles it', async() => {
    // risk: data accuracy — a request whose card was lost (reload, other channel) must still be answerable in its chat.
    world.desktop.db.jobs.set('tab', { parent: 'root', visible: true, channel: DESKTOP, jobId: 'job-tab', label: 'Delivery lead' });
    const asked = KINDS[0].ask(world.desktop, 'tab');
    await flushPromises();
    world.desktop.sent.splice(0); // the websocket card is lost
    await asked;
    world.tab.mount('fatal');
    world.root.mount('fatal');
    await world.settle();

    const row = await world.desktop.decideRow();
    expect(row.cardConversationId).toBe('tab');
    const [card] = world.tab.cards(row.id);
    expect(world.tab.cards(row.id)).toHaveLength(1);
    expect(world.root.cards(row.id)).toHaveLength(0);
    await KINDS[0].answerInChat(card);
    await world.settle();
    expect(world.desktop.db.rows.get(row.id)).toMatchObject(KINDS[0].settled);
  });
});

describe('an open-text question asked through the Claude Code MCP tool', () => {
  it('keeps freeText through the MCP input schema and becomes an answerable card and Decide row', async() => {
    // risk: data accuracy — the MCP schema must not strip freeText, or an open-text question is refused and never reaches the human.
    world.root.mount('fatal');
    const tool = (new MCPServerHost() as any).buildMcpServer({ state: { metadata: { threadId: 'root', wsChannel: DESKTOP } } })._registeredTools.ask_user_question;
    const input = tool.inputSchema.parse({ questions: [{ question: 'Which staging URL?', freeText: true }] });
    const receipt = await tool.handler(input, {});
    await world.settle();

    expect(receipt.isError).toBeFalsy();
    const row = await world.desktop.decideRow();
    expect(row.questions).toEqual([expect.objectContaining({ question: 'Which staging URL?', freeText: true, options: [] })]);
    const [card] = world.root.cards(row.id);
    await answerFreeText(card, 'https://staging.example.test');
    await world.settle();
    expect(world.desktop.db.rows.get(row.id)).toMatchObject({ status: 'answered', answers: [{ question: 'Which staging URL?', selected: ['https://staging.example.test'] }] });
  });
});

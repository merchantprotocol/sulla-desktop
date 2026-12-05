// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { DecisionAskerWaiter } from '@pkg/agent/services/DecisionAskerWaiter';
import { DecisionAuthorityPolicy } from '@pkg/agent/services/DecisionAuthorityPolicy';
import { DecisionCardTargetResolver } from '@pkg/agent/services/DecisionCardTargetResolver';
import type { DecisionChatCard } from '@pkg/agent/services/DecisionChatCard';
import { DecisionRouteResolver } from '@pkg/agent/services/DecisionRouteResolver';
import { DecisionService } from '@pkg/agent/services/DecisionService';
import type { AgentWaitRequest } from '@pkg/agent/services/AgentWaitRequest';
import { ReportProgressWorker } from '@pkg/agent/tools/agents/report_progress';
import { AskUserQuestionWorker } from '@pkg/agent/tools/meta/ask_user_question';
import type { AgentTraceHistoryData } from '@pkg/agent/app/Services/AgentTraceHistory';
import { MCPServerHost } from '@pkg/main/MCPServerHost';
import { SubAgentTraceProjection } from '@pkg/pages/chat/components/transcript/SubAgentTraceProjection';
import type { AgentStateRow } from '@pkg/shared/agentState/AgentStateSnapshot';
import type { DecisionRecord } from '@pkg/shared/decisions';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, ipcMain: { handle: vi.fn(), on: vi.fn() }, safeStorage: {} };
});
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: { query: vi.fn(() => Promise.resolve([])) } }));

const progress = vi.hoisted(() => ({
  taskForThread: vi.fn(), appendCheckin: vi.fn(), publish: vi.fn(), notifyParent: vi.fn(), touch: vi.fn(),
  notifyPresentationChange: vi.fn(), itemsForTask: vi.fn(),
}));
vi.mock('@pkg/agent/database/models/AgentJobMessagingModel', () => ({
  AgentJobMessagingModel: { taskForThread: progress.taskForThread, appendCheckin: progress.appendCheckin },
}));
vi.mock('@pkg/agent/app/Providers/AgentJobServiceProvider', () => ({
  agentJobProvider: {
    blockerParents: { notify: progress.notifyParent },
    blockerDecisions: { publish: progress.publish },
    states: { touch: progress.touch, notifyPresentationChange: progress.notifyPresentationChange },
    reviewItems: { itemsForTask: progress.itemsForTask },
  },
}));

const live = vi.hoisted(() => ({
  service: undefined as any,
  requestDispatches: [] as { serviceIdentity: string; question: string }[],
}));
// Exercise the real DecisionService behind both production entry points while keeping persistence synthetic.
vi.mock('@pkg/agent/services/DecisionService', async(importOriginal) => {
  const actual = await importOriginal<typeof import('@pkg/agent/services/DecisionService')>();
  const decisionService = new Proxy({}, { get: (_target, key) => {
    const service = live.service;
    const value = service?.[key];
    if (key === 'requestQuestion' && typeof value === 'function') return (...args: any[]) => {
      live.requestDispatches.push({ serviceIdentity: service?.fixtureIdentity ?? 'unknown',
        question: args[0]?.questions?.[0]?.question ?? '' });
      return value.apply(service, args);
    };
    return typeof value === 'function' ? value.bind(service) : value;
  } });
  return { ...actual, decisionService };
});

const ROOT_THREAD = 'fixture-root-chat';
const PARENT_THREAD = 'fixture-parent-agent';
const CHILD_THREAD = 'fixture-child-agent';
const DESKTOP = 'sulla-desktop';
const QUESTION = { questions: [{ question: 'Which option?', options: [{ label: 'A' }, { label: 'B' }] }] };
const CHECKIN_PROGRESS = 'check-in progress';
const TWENTY_MINUTES = 20 * 60 * 1000;

interface ParkCall { jobId: string; taskIndex: number; reason: string }

/** In-memory DB/job boundary; all request, routing, receipt, card and activity code remains production code. */
class QuestionWaitFixture {
  readonly serviceIdentity: string;
  readonly records = new Map<string, DecisionRecord>();
  readonly cards = new Map<string, DecisionChatCard>();
  readonly taskStatuses = new Map<string, string>();
  readonly parkCalls: ParkCall[] = [];
  readonly deliveredCards: DecisionChatCard[] = [];
  readonly insertInvocations: Array<{ serviceIdentity: string; recordId: string; title: string }> = [];
  private readonly tasks = new Map<string, any>([
    [CHILD_THREAD, {
      jobId: 'fixture-child-job', taskIndex: 2, jobStatus: 'running', taskStatus: 'running',
      threadId: CHILD_THREAD, agentId: 'fixture-worker', label: 'Fixture worker',
      parentThreadId: PARENT_THREAD, parentChannel: 'fixture-manager-channel', parentJobId: 'fixture-parent-job',
    }],
    [PARENT_THREAD, {
      jobId: 'fixture-parent-job', taskIndex: 0, jobStatus: 'running', taskStatus: 'running',
      threadId: PARENT_THREAD, agentId: 'fixture-manager', label: 'Fixture manager',
      parentThreadId: ROOT_THREAD, parentChannel: DESKTOP, parentJobId: null,
    }],
  ]);

  private readonly pendingDecisions = {
    ancestry: async(threadId: string) => threadId === CHILD_THREAD
      ? [CHILD_THREAD, PARENT_THREAD, ROOT_THREAD]
      : [threadId],
    cardHop: async(threadId: string) => {
      if (threadId === CHILD_THREAD) return { visible: false, parentThreadId: PARENT_THREAD, parentChannel: 'fixture-manager-channel' };
      if (threadId === PARENT_THREAD) return { visible: false, parentThreadId: ROOT_THREAD, parentChannel: DESKTOP };
      return threadId === ROOT_THREAD ? { visible: true } : null;
    },
    taskForThread: async(threadId: string) => {
      const task = this.tasks.get(threadId);
      if (!task) return null;
      const state = this.taskStatuses.get(task.jobId) ?? 'running';
      return { ...task, jobStatus: state, taskStatus: state };
    },
    findOpenQuestion: async() => undefined,
    findById: async(id: string) => {
      const record = this.records.get(id);
      return record ? structuredClone(record) : undefined;
    },
  };

  readonly service = new DecisionService({ handle: async() => ({ settled: false }) } as any, {
    decisions: {
      insert: async(record: DecisionRecord, _session: string, card: DecisionChatCard) => {
        this.insertInvocations.push({ serviceIdentity: this.serviceIdentity, recordId: record.id, title: record.title });
        if (this.records.has(record.id)) throw new Error('Duplicate synthetic decision id.');
        this.records.set(record.id, structuredClone(record));
        this.cards.set(record.id, structuredClone(card));
      },
    } as any,
    approvalPolicies: {} as any,
    pendingDecisions: this.pendingDecisions as any,
    authorityPolicy: new DecisionAuthorityPolicy(),
    routeResolver: new DecisionRouteResolver(this.pendingDecisions),
    askerWaiter: new DecisionAskerWaiter({ park: async(jobId: string, taskIndex: number, request: AgentWaitRequest) => {
      this.parkCalls.push({ jobId, taskIndex, reason: request.reason });
    } } as any),
    parentFyiNotifier: { notify: async() => undefined } as any,
    cardTargets: new DecisionCardTargetResolver(this.pendingDecisions, { warn: () => undefined }),
    cardWriter: { deliver: async(card: DecisionChatCard) => { this.deliveredCards.push(structuredClone(card)); return true } } as any,
    cardBackfillStore: { liveWithoutCard: async() => [], addMissing: async() => false } as any,
    escalation: { start: async() => undefined } as any,
  });

  constructor(serviceIdentity = 'question-fixture-service') {
    this.serviceIdentity = serviceIdentity;
    (this.service as any).fixtureIdentity = serviceIdentity;
    live.service = this.service;
  }

  mcpQuestionTool(threadId: string, channel = DESKTOP): { handler(input: unknown, extra: unknown): Promise<any> } {
    const session = { state: { metadata: { threadId, wsChannel: channel } } };
    return (new MCPServerHost() as any).buildMcpServer(session)._registeredTools.ask_user_question;
  }

  async askInProcess(threadId: string, channel = DESKTOP): Promise<any> {
    const worker = new AskUserQuestionWorker() as any;
    worker.state = { metadata: { threadId, wsChannel: channel } };
    return worker._validatedCall(QUESTION);
  }
}

class ReportProgressHarness extends ReportProgressWorker {
  run(threadId: string, input: unknown) {
    this.setState({ metadata: { threadId, wsChannel: 'fixture-child-channel' } } as any);
    return this._validatedCall(input);
  }
}

afterEach(() => { live.service = undefined; live.requestDispatches.length = 0 });

describe('question receipts and check-in trace projection', () => {
  it('dispatches a top-level native question to a saved human-owned decision and returns a receipt', async() => {
    const fixture = new QuestionWaitFixture();
    const reply = await fixture.mcpQuestionTool(ROOT_THREAD).handler(QUESTION, {});
    const record = [...fixture.records.values()][0];
    const card = fixture.cards.get(record.id)!;

    expect(reply.content[0].text).toContain(record.id);
    expect(reply.content[0].text).toContain('remains open until answered or dismissed');
    expect(reply.content[0].text).not.toContain('User answered:');
    expect(record).toMatchObject({ status: 'pending', attention: 'active', conversationId: ROOT_THREAD });
    expect(record.route).toBeUndefined();
    expect(card.threadId).toBe(ROOT_THREAD);
    expect(fixture.deliveredCards).toEqual([expect.objectContaining({ decisionId: record.id, threadId: ROOT_THREAD })]);
  });

  it('the in-process delegated ask_user_question worker returns a receipt without parking', async() => {
    const fixture = new QuestionWaitFixture();
    const receipt = await fixture.askInProcess(CHILD_THREAD, 'fixture-child-channel');
    const record = [...fixture.records.values()][0];

    expect(receipt.successBoolean).toBe(true);
    expect(receipt.responseString).toContain(record.id);
    expect(receipt.responseString).toContain('remains open until answered or dismissed');
    expect(record).toMatchObject({ status: 'pending', conversationId: CHILD_THREAD,
      route: { authority: 'any', holderIndex: 0 } });
    expect(record.answers).toBeUndefined();
    expect(fixture.deliveredCards).toEqual([expect.objectContaining({ decisionId: record.id, threadId: ROOT_THREAD })]);
    expect(fixture.parkCalls).toEqual([]);
    expect(fixture.taskStatuses.get('fixture-child-job') ?? 'running').toBe('running');
  });

  it('returns a delegated question receipt without parking the asker', async() => {
    // risk: question liveness — a durable card must not park a delegated task or prescribe a wait.
    const fixture = new QuestionWaitFixture();
    const reply = await fixture.mcpQuestionTool(CHILD_THREAD, 'fixture-child-channel').handler(QUESTION, {});
    const record = [...fixture.records.values()][0];
    const card = fixture.cards.get(record.id)!;
    const holder = record.route?.chain[record.route.holderIndex];

    expect(reply.content[0].text).toContain(record.id);
    expect(reply.content[0].text).toContain('remains open until answered or dismissed');
    expect(reply.content[0].text).not.toContain('End this turn and wait');
    expect(record).toMatchObject({ status: 'pending', attention: 'active', conversationId: CHILD_THREAD, route: { authority: 'any', holderIndex: 0 } });
    expect(holder).toMatchObject({ kind: 'agent', threadId: PARENT_THREAD });
    expect(card.threadId).toBe(ROOT_THREAD);
    expect(card.card.toolQuestion).not.toHaveProperty('route');
    expect(fixture.deliveredCards).toEqual([expect.objectContaining({ decisionId: record.id, threadId: ROOT_THREAD })]);
    expect(fixture.parkCalls).toEqual([]);
    expect(fixture.taskStatuses.get('fixture-child-job') ?? 'running').toBe('running');
  });

  it('saves concurrent delegated questions without parking the asker', async() => {
    // risk: question liveness — multiple durable cards must coexist while the delegated task stays runnable.
    const fixture = new QuestionWaitFixture('concurrent-cards');
    const handler = fixture.mcpQuestionTool(CHILD_THREAD, 'fixture-child-channel').handler;
    const firstQuestion = QUESTION;
    const secondQuestion = { questions: [{ question: 'Which route?', options: [{ label: 'North' }, { label: 'South' }] }] };
    const [firstReply, secondReply] = await Promise.all([handler(firstQuestion, {}), handler(secondQuestion, {})]);
    const receiptId = (reply: any) => reply.content?.[0]?.text?.match(/\(request ([^)]+)\)/)?.[1];
    const firstReceiptId = receiptId(firstReply);
    const secondReceiptId = receiptId(secondReply);

    expect(firstReply.isError).toBeFalsy();
    expect(secondReply.isError).toBeFalsy();
    expect(firstReceiptId).toBeTruthy();
    expect(secondReceiptId).toBeTruthy();
    expect(firstReceiptId).not.toBe(secondReceiptId);
    expect(live.requestDispatches).toEqual(expect.arrayContaining([
      expect.objectContaining({ serviceIdentity: 'concurrent-cards', question: 'Which option?' }),
      expect.objectContaining({ serviceIdentity: 'concurrent-cards', question: 'Which route?' }),
    ]));
    expect(fixture.insertInvocations).toEqual(expect.arrayContaining([
      expect.objectContaining({ serviceIdentity: 'concurrent-cards', recordId: firstReceiptId }),
      expect.objectContaining({ serviceIdentity: 'concurrent-cards', recordId: secondReceiptId }),
    ]));

    const records = [...fixture.records.values()];
    const ids = new Set(records.map(record => record.id));

    expect(records).toHaveLength(2);
    expect(ids.size).toBe(2);
    expect(records.map(record => record.title)).toEqual(expect.arrayContaining(['Which option?', 'Which route?']));
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'pending', conversationId: CHILD_THREAD }),
      expect.objectContaining({ status: 'pending', conversationId: CHILD_THREAD }),
    ]));
    const firstReplyIds = records.filter(record => firstReply.content[0].text.includes(record.id)).map(record => record.id);
    const secondReplyIds = records.filter(record => secondReply.content[0].text.includes(record.id)).map(record => record.id);
    expect(firstReplyIds).toHaveLength(1);
    expect(secondReplyIds).toHaveLength(1);
    expect(firstReplyIds[0]).not.toBe(secondReplyIds[0]);
    expect(fixture.deliveredCards).toHaveLength(2);
    expect(fixture.parkCalls).toEqual([]);
    expect(fixture.taskStatuses.get('fixture-child-job') ?? 'running').toBe('running');
  });

  it('does not let a 20-minute-old check-in obscure an unrelated wait reason or independent work', async() => {
    // risk: task liveness — stale progress text obscures a separate task's current wait reason.
    const checkinAt = Date.now() - TWENTY_MINUTES;
    const parkedAt = Date.now();
    const target = { jobId: 'fixture-progress-job', taskIndex: 0, threadId: 'fixture-progress-thread',
      parentChannel: 'fixture-parent-channel', label: 'Progress worker' };
    const savedCheckins: AgentTraceHistoryData['checkins'][number][] = [];
    progress.taskForThread.mockResolvedValue(target);
    progress.appendCheckin.mockImplementation(async(threadId: string, input: any) => {
      const checkin = { ...input, blockers: input.blockers ?? [], filesTouched: input.filesTouched ?? [], createdAt: checkinAt };
      savedCheckins.push(checkin);
      return { target, checkin, blockersChanged: true };
    });
    progress.publish.mockResolvedValue(undefined);

    const progressReply = await new ReportProgressHarness().run(target.threadId, {
      step: 'progress', summary: CHECKIN_PROGRESS, percent: 40,
    });
    const progressReceipt = JSON.parse(progressReply.responseString);
    expect(progressReply.successBoolean).toBe(true);
    expect(progressReceipt).toMatchObject({ recorded: true, jobId: target.jobId, taskIndex: target.taskIndex,
      checkin: { summary: CHECKIN_PROGRESS, createdAt: checkinAt } });
    expect(savedCheckins).toHaveLength(1);
    expect(parkedAt - checkinAt).toBeGreaterThanOrEqual(TWENTY_MINUTES);

    const waitReason = 'Waiting for the synthetic independent process';
    const parkedTask: AgentStateRow = {
      key: `${ target.jobId }:${ target.taskIndex }`, jobId: target.jobId, taskIndex: target.taskIndex,
      parentJobId: 'fixture-parent-job', parentTaskIndex: 0, rootThreadId: ROOT_THREAD, threadId: target.threadId,
      depth: 2, agentId: 'fixture-progress-worker', label: 'Progress worker', visibility: 'hidden', state: 'parked',
      stateReason: null, waitReason, wakeAt: null, killedByHuman: false, waitingOnChildren: 0,
      startedAt: new Date(checkinAt - 60_000).toISOString(), endedAt: null,
      lastActivityAt: new Date(parkedAt).toISOString(), actionCount: 2,
      lastCheckinAt: new Date(checkinAt).toISOString(), lastCheckinSummary: progressReceipt.checkin.summary,
      toolInFlight: null, runtimeAlive: null, canMessage: true, canStop: true, canOpen: true,
    };
    const activeTask: AgentStateRow = {
      ...parkedTask, key: 'fixture-independent-job:0', jobId: 'fixture-independent-job', taskIndex: 0,
      threadId: 'fixture-independent-thread', agentId: 'fixture-independent-worker', label: 'Independent worker',
      state: 'working', waitReason: null, lastActivityAt: new Date(checkinAt + 1_000).toISOString(),
      lastCheckinAt: new Date(checkinAt + 1_000).toISOString(), lastCheckinSummary: 'Independent work continues',
      toolInFlight: { name: 'synthetic command', since: new Date(checkinAt + 1_000).toISOString() },
    };
    const launch = (id: string, jobId: string, taskIndex: number, threadId: string, label: string) => ({
      kind: 'subagent_exchange', id, createdAt: checkinAt - 30_000, direction: 'to_agent', jobId, taskIndex,
      conversationId: threadId, agentId: label, label, summary: 'Started', detail: '', status: 'running',
    } as any);
    const messages = [
      launch('fixture-child-launch', target.jobId, target.taskIndex, target.threadId, 'Progress worker'),
      launch('fixture-independent-launch', 'fixture-independent-job', 0, activeTask.threadId!, 'Independent worker'),
    ];
    const history: AgentTraceHistoryData = { checkins: savedCheckins, messages: [] };
    const trace = new SubAgentTraceProjection();
    const current = trace.statusRowsByMessage(messages, { agents: [parkedTask, activeTask] });
    const [parkedRow] = current.get('fixture-child-launch') ?? [];
    const [activeRow] = current.get('fixture-independent-launch') ?? [];
    const timeline = trace.eventRowsByMessage(messages, { agents: [parkedTask, activeTask],
      histories: new Map([[`${ target.jobId }:${ target.taskIndex }`, history]]) });
    const priorCheckin = timeline.get('fixture-child-launch')?.find(row => row.verb === 'Check-in');

    // This independent parked task isolates stale check-in projection from question/turn behavior.
    // No provider stream is simulated, so the fixture does not claim that any model request settled.
    expect(priorCheckin).toMatchObject({ target: 'progress', note: CHECKIN_PROGRESS, at: checkinAt, status: 'ok' });
    expect(parkedRow).toBeDefined();
    expect(parkedRow!.status).not.toBe('working');
    expect(parkedRow!.note).toBe(waitReason);
    expect(activeRow).toMatchObject({ status: 'working', note: 'Independent work continues' });
  });
});

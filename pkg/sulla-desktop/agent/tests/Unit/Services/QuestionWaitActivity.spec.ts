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
import { AskUserQuestionWorker } from '@pkg/agent/tools/meta/ask_user_question';
import { MCPServerHost } from '@pkg/main/MCPServerHost';
import { deriveThreadActivity } from '@pkg/pages/chat/messages/threadActivity';
import type { ToolQuestionMessage } from '@pkg/pages/chat/models/Message';
import type { DecisionRecord } from '@pkg/shared/decisions';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, ipcMain: { handle: vi.fn(), on: vi.fn() }, safeStorage: {} };
});
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: { query: vi.fn(() => Promise.resolve([])) } }));

const live = vi.hoisted(() => ({ service: undefined as any }));
// Exercise the real DecisionService behind both production entry points while keeping persistence synthetic.
vi.mock('@pkg/agent/services/DecisionService', async(importOriginal) => {
  const actual = await importOriginal<typeof import('@pkg/agent/services/DecisionService')>();
  const decisionService = new Proxy({}, { get: (_target, key) => {
    const value = live.service?.[key];
    return typeof value === 'function' ? value.bind(live.service) : value;
  } });
  return { ...actual, decisionService };
});

const ROOT_THREAD = 'fixture-root-chat';
const PARENT_THREAD = 'fixture-parent-agent';
const CHILD_THREAD = 'fixture-child-agent';
const DESKTOP = 'sulla-desktop';
const QUESTION = { questions: [{ question: 'Which option?', options: [{ label: 'A' }, { label: 'B' }] }] };

interface ParkCall { jobId: string; taskIndex: number; reason: string }

/** In-memory DB/job boundary; all request, routing, receipt, card and activity code remains production code. */
class QuestionWaitFixture {
  readonly records = new Map<string, DecisionRecord>();
  readonly cards = new Map<string, DecisionChatCard>();
  readonly taskStatuses = new Map<string, string>();
  readonly parkCalls: ParkCall[] = [];
  readonly deliveredCards: DecisionChatCard[] = [];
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
        if (this.records.has(record.id)) throw new Error('Duplicate synthetic decision id.');
        this.records.set(record.id, structuredClone(record));
        this.cards.set(record.id, structuredClone(card));
      },
    } as any,
    approvalPolicies: {} as any,
    pendingDecisions: this.pendingDecisions as any,
    authorityPolicy: new DecisionAuthorityPolicy(),
    routeResolver: new DecisionRouteResolver(this.pendingDecisions),
    askerWaiter: new DecisionAskerWaiter({ park: async(jobId, taskIndex, request) => {
      this.parkCalls.push({ jobId, taskIndex, reason: request.reason });
      this.taskStatuses.set(jobId, 'parked');
    } } as any),
    parentFyiNotifier: { notify: async() => undefined } as any,
    cardTargets: new DecisionCardTargetResolver(this.pendingDecisions, { warn: () => undefined }),
    cardWriter: { deliver: async(card: DecisionChatCard) => { this.deliveredCards.push(structuredClone(card)); return true } } as any,
    cardBackfillStore: { liveWithoutCard: async() => [], addMissing: async() => false } as any,
    escalation: { start: async() => undefined } as any,
  });

  constructor() {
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

  activityFor(record: DecisionRecord, card: DecisionChatCard) {
    const toolQuestion = card.card.toolQuestion as { questionId: string; questions: ToolQuestionMessage['questions'] };
    const message: ToolQuestionMessage = {
      id: toolQuestion.questionId as any,
      questionId: toolQuestion.questionId,
      kind: 'tool_question',
      status: record.status === 'pending' ? 'pending' : record.status === 'expired' ? 'timed_out' : 'answered',
      createdAt: record.createdAt,
      questions: toolQuestion.questions,
    };
    return deriveThreadActivity({ running: false, messages: [message], agents: [], heartbeatMinutes: null });
  }
}

afterEach(() => { live.service = undefined });

describe('question receipts and chat activity projection', () => {
  it('dispatches a top-level native question to a saved human-owned decision and projects Needs you', async() => {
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
    expect(fixture.activityFor(record, card).state).toBe('you');
  });

  it('the in-process ask_user_question worker also returns a receipt, not a synchronous provider answer', async() => {
    const fixture = new QuestionWaitFixture();
    const receipt = await fixture.askInProcess(ROOT_THREAD);
    const record = [...fixture.records.values()][0];

    expect(receipt.successBoolean).toBe(true);
    expect(receipt.responseString).toContain(record.id);
    expect(receipt.responseString).toContain('remains open until answered or dismissed');
    expect(record.status).toBe('pending');
    expect(record.answers).toBeUndefined();
    expect(fixture.deliveredCards).toEqual([expect.objectContaining({ decisionId: record.id, threadId: ROOT_THREAD })]);
  });

  it('does not project a parent-held delegated question as a direct human blocker', async() => {
    // risk: user communication — route-aware Decide gives the parent agent first hold, but the root chat currently says "Needs you".
    const fixture = new QuestionWaitFixture();
    const reply = await fixture.mcpQuestionTool(CHILD_THREAD, 'fixture-child-channel').handler(QUESTION, {});
    const record = [...fixture.records.values()][0];
    const card = fixture.cards.get(record.id)!;
    const holder = record.route?.chain[record.route.holderIndex];
    const activity = fixture.activityFor(record, card);

    expect(reply.content[0].text).toContain(record.id);
    expect(reply.content[0].text).toContain('End this turn and wait');
    expect(record).toMatchObject({ status: 'pending', attention: 'active', conversationId: CHILD_THREAD, route: { authority: 'any', holderIndex: 0 } });
    expect(holder).toMatchObject({ kind: 'agent', threadId: PARENT_THREAD });
    expect(card.threadId).toBe(ROOT_THREAD);
    expect(card.card.toolQuestion).not.toHaveProperty('route');
    expect(fixture.deliveredCards).toEqual([expect.objectContaining({ decisionId: record.id, threadId: ROOT_THREAD })]);
    expect(fixture.parkCalls).toEqual([expect.objectContaining({ jobId: 'fixture-child-job', taskIndex: 2, reason: expect.stringContaining(record.id) })]);
    expect(fixture.taskStatuses.get('fixture-child-job')).toBe('parked');
    // This is a presentation assertion only; the independent task/decision state above records what actually settled.
    // No model turn is simulated here, so a chat projection cannot be mistaken for a retained provider turn.
    expect(activity.state).not.toBe('you');
  });
});

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import type { DecisionRecord, DecisionResponse, DecisionRouteEntry, DecisionRouteHistoryEntry } from '@pkg/shared/decisions';
import { DecisionRouteResolver } from '../../../services/DecisionRouteResolver';
import { DecisionAuthorityPolicy } from '../../../services/DecisionAuthorityPolicy';
import { DecisionEscalationService } from '../../../services/DecisionEscalationService';
import { DecisionHolderNotifier, type DecisionHolderDelivery } from '../../../services/DecisionHolderNotifier';
import { DecisionService } from '../../../services/DecisionService';
import { LateDecisionAnswerHandler } from '../../../services/LateDecisionAnswerHandler';
import type { DecisionRoutePatch, DecisionSettlementStatus, DecisionTransitionActor } from '../../../repositories/DecisionRouteTransitionSqlBuilder';
import type { AgentJobTaskTarget } from '../../../database/models/AgentJobMessagingModel';

class MemoryDecisionStore {
  private readonly records = new Map<string, DecisionRecord>();
  readonly settleCalls: Array<{ id: string; actor: DecisionTransitionActor; status: DecisionSettlementStatus }> = [];
  askerTask?: AgentJobTaskTarget;
  readonly deliveredJobAnswers: Array<{ jobId: string; taskIndex: number; message: string }> = [];
  failOpenRoutedQuestionsOnce = false;
  refuseNextJobAnswer = false;
  refuseNextLateAnswer = false;
  lateChatAnswers: DecisionRecord[] = [];
  lateChatMessages: Array<{ conversationId: string; body: string }> = [];

  put(record: DecisionRecord): void { this.records.set(record.id, structuredClone(record)) }
  async insert(record: DecisionRecord): Promise<void> { this.put(record) }
  async settle(id: string, status: string, record: DecisionRecord): Promise<boolean> {
    const previous = this.records.get(id);
    if (!previous || !['pending', 'deferred'].includes(previous.status)) return false;
    this.put({ ...record, status: status as DecisionRecord['status'] });
    return true;
  }
  async findById(id: string): Promise<DecisionRecord | undefined> { const record = this.records.get(id); return record && structuredClone(record) }
  async findOpenQuestion(): Promise<undefined> { return undefined }
  async ancestry(): Promise<string[]> { return [] }
  async taskForThread(threadId: string): Promise<AgentJobTaskTarget | null> { return this.askerTask?.threadId === threadId ? this.askerTask : null }
  async expireOpenDecisions(): Promise<DecisionRecord[]> { return [] }
  async queueLateAnswer(record: DecisionRecord, answers: { question: string; selected: string[] }[], body: string, options: { retainOnly?: boolean } = {}): Promise<DecisionRecord | undefined> {
    if (this.refuseNextLateAnswer) { this.refuseNextLateAnswer = false; return undefined }
    const current = this.records.get(record.id);
    const route = current?.route;
    const actor = record.answeredBy ?? { kind: 'human' as const };
    const statusAllowsAnswer = current?.status === 'expired' ||
      (['pending', 'deferred'].includes(current?.status ?? '') && (actor.kind === 'human' || current?.payload?.answerRoute === 'inbox')) ||
      (current?.status === 'answered' && current.answerDelivery === 'interrupted' && current.attention === 'active' && actor.kind === 'human') ||
      (current?.status === 'answered' && current.answerDelivery == null && current.answeredBy?.kind === actor.kind && JSON.stringify(current.answers) === JSON.stringify(answers));
    if (!current || current.answerDelivery || !statusAllowsAnswer ||
      (current.status !== 'answered' && !['active', undefined].includes(current.attention)) ||
      (current.status === 'answered' && current.answerDelivery !== 'interrupted' && (current.answeredBy?.kind !== actor.kind || JSON.stringify(current.answers) !== JSON.stringify(answers)))) return undefined;
    if (actor.kind === 'agent' && (!route || !route.chain.some(entry => entry.kind === 'agent' && entry.threadId === actor.threadId))) return undefined;
    const history: DecisionRouteHistoryEntry = {
      threadId: actor.kind === 'agent' ? actor.threadId ?? '' : route?.chain.at(-1)?.threadId ?? current.conversationId,
      agentId: actor.kind === 'agent' ? actor.agentId ?? 'agent' : 'human', action: 'answered', at: this.records.size,
      ...(actor.kind === 'agent' && actor.note ? { note: actor.note.slice(0, 500) } : {}),
    };
    const answered = { ...current, status: 'answered' as const, attention: 'answered' as const,
      answerDelivery: options.retainOnly ? 'unavailable' as const : 'queued' as const, answeredBy: actor, answers,
      ...(route && current.status !== 'answered' ? { route: { ...route, history: [...route.history, history] } } : {}) };
    this.put(answered);
    this.lateChatAnswers.push(structuredClone(answered));
    this.lateChatMessages.push({ conversationId: current.conversationId, body });
    return structuredClone(answered);
  }
  async recordJobAnswer(record: DecisionRecord, answers: { question: string; selected: string[] }[]): Promise<DecisionRecord | undefined> {
    if (this.refuseNextJobAnswer) { this.refuseNextJobAnswer = false; return undefined }
    const current = this.records.get(record.id);
    if (!current) return undefined;
    const actor = record.answeredBy ?? { kind: 'human' as const };
    const settledRetry = current.status === 'answered' && current.answerDelivery == null &&
      JSON.stringify(current.answeredBy) === JSON.stringify(actor) && JSON.stringify(current.answers) === JSON.stringify(answers);
    const statusAllowsAnswer = current.status === 'expired' ||
      (['pending', 'deferred'].includes(current.status) && current.payload?.answerRoute === 'inbox') || settledRetry;
    const attentionAllowsAnswer = current.status === 'answered' || !['answered', 'dismissed'].includes(current.attention ?? '');
    if (!statusAllowsAnswer || !attentionAllowsAnswer) return undefined;
    const route = current.route;
    if (actor.kind === 'agent' && (!route || !route.chain.some(entry => entry.kind === 'agent' && entry.threadId === actor.threadId))) return undefined;
    const history: DecisionRouteHistoryEntry = { threadId: actor.kind === 'agent' ? actor.threadId ?? '' : route?.chain.at(-1)?.threadId ?? current.conversationId,
      agentId: actor.kind === 'agent' ? actor.agentId ?? 'agent' : 'human', action: 'answered', at: this.records.size,
      ...(actor.kind === 'agent' && actor.note ? { note: actor.note.slice(0, 500) } : {}) };
    const answered = { ...current, status: 'answered' as const, attention: 'answered' as const, answerDelivery: 'queued' as const,
      answeredBy: actor, answers, ...(route && current.status !== 'answered' ? { route: { ...route, history: [...route.history, history] } } : {}) };
    this.put(answered);
    return structuredClone(answered);
  }
  async find(conversationId: string): Promise<{ id: string } | null> { return { id: conversationId } }
  async markJobAnswerDelivered(id: string): Promise<boolean> {
    const current = this.records.get(id);
    if (!current || current.answerDelivery !== 'queued') return false;
    this.put({ ...current, answerDelivery: 'delivered' });
    return true;
  }
  async openRoutedQuestions(): Promise<DecisionRecord[]> {
    if (this.failOpenRoutedQuestionsOnce) { this.failOpenRoutedQuestionsOnce = false; throw new Error('database not ready') }
    return [...this.records.values()].filter(record => record.kind === 'question' && record.status === 'pending' && record.attention === 'active' && record.route?.authority === 'any').map(record => structuredClone(record));
  }

  async claimHolder(id: string, expectedIndex: number, actor: DecisionTransitionActor, patch: DecisionRoutePatch): Promise<boolean> {
    const record = this.records.get(id);
    if (!record || record.status !== 'pending' || actor.kind !== 'system' || record.route?.holderIndex !== expectedIndex || record.route.deliveredAt != null) return false;
    this.put({ ...record, route: { ...record.route, ...patch } });
    return true;
  }

  async advanceHolder(id: string, expectedIndex: number, actor: DecisionTransitionActor, patch: DecisionRoutePatch,
    history: DecisionRouteHistoryEntry, deadlineNow?: number): Promise<boolean> {
    const record = this.records.get(id);
    const route = record?.route;
    if (!record || record.status !== 'pending' || !route || route.holderIndex !== expectedIndex) return false;
    if (actor.kind === 'agent' && route.chain[expectedIndex]?.threadId !== actor.threadId) return false;
    if (deadlineNow !== undefined && (route.holderDeadline == null || route.holderDeadline > deadlineNow)) return false;
    this.put({ ...record, route: { ...route, ...patch, history: [...route.history, history] } });
    return true;
  }

  async settleAs(id: string, expectedIndex: number, actor: DecisionTransitionActor, status: DecisionSettlementStatus,
    patch: Partial<Omit<DecisionRecord, 'route'>>, history: DecisionRouteHistoryEntry[] = []): Promise<boolean> {
    this.settleCalls.push({ id, actor, status });
    const record = this.records.get(id);
    const route = record?.route;
    if (!record || !route || !['pending', 'deferred'].includes(record.status) || (record.kind === 'question' && record.attention !== 'active')) return false;
    if (actor.kind === 'agent') {
      if (!route.chain.some(entry => entry.kind === 'agent' && entry.threadId === actor.threadId)) return false;
      if (record.kind === 'approval' ? !['approved', 'denied'].includes(status) : status !== 'answered') return false;
    }
    if (actor.kind === 'system' && status !== 'expired') return false;
    this.put({ ...record, ...patch, status, route: { ...route, history: [...route.history, ...history] } });
    return true;
  }
}

class RecordingDelivery implements DecisionHolderDelivery {
  readonly delivered: Array<{ holder: string; message: string }> = [];
  readonly jobMessages: Array<Parameters<DecisionHolderDelivery['sendJob']>[0]> = [];
  unavailableTools = new Set<string>();
  activeChats = new Set<string>();
  throwsOnDelivery = false;
  beforeDeliver?: () => void;
  deliveryGate?: Promise<void>;

  async sendJob(input: Parameters<DecisionHolderDelivery['sendJob']>[0]) {
    if (this.throwsOnDelivery) throw new Error('delivery unavailable');
    this.beforeDeliver?.();
    this.jobMessages.push(input);
    this.delivered.push({ holder: `${ input.jobId }:${ input.taskIndex }`, message: input.message });
    await this.deliveryGate;
    return {
      successBoolean: true,
      responseString: 'Message queued for delivery.',
      result: {
        targetedTasks: [input.taskIndex],
        messageIdsByTask: [{ taskIndex: input.taskIndex, id: `decision-message-${ input.taskIndex }`, threadId: `decision-thread-${ input.taskIndex }` }],
      },
    };
  }
  enqueueChat(_channel: string, threadId: string, entry: { notice: string }): boolean {
    if (this.throwsOnDelivery) throw new Error('delivery unavailable');
    this.beforeDeliver?.();
    this.delivered.push({ holder: threadId, message: entry.notice });
    return true;
  }
  async canUseTool(holder: DecisionRouteEntry): Promise<boolean> { return !this.unavailableTools.has(holder.threadId) }
  async humanIsActive(_channel: string, threadId: string): Promise<boolean> { return this.activeChats.has(threadId) }
  async canSteer(): Promise<boolean> { return true }
}

class FixedRouteResolver {
  constructor(private readonly chain: DecisionRouteEntry[], private readonly unavailable = new Set<string>()) {}
  async resolve(): Promise<DecisionRouteEntry[]> { return structuredClone(this.chain) }
  async liveness(holder: DecisionRouteEntry): Promise<'available' | 'unavailable'> { return this.unavailable.has(holder.threadId) ? 'unavailable' : 'available' }
}

class EscalationHarness {
  readonly store = new MemoryDecisionStore();
  readonly delivery = new RecordingDelivery();
  readonly notifier = new DecisionHolderNotifier(this.delivery);
  readonly authority = new DecisionAuthorityPolicy();
  readonly routeResolver: any;
  readonly escalation: DecisionEscalationService;
  readonly decisions: DecisionService;
  readonly askerMessages: Array<{ jobId: string; taskIndex: number; message: string }> = [];
  readonly chatAnswerWakes: Array<{ channel: string; type: string }> = [];
  now = 100;

  constructor(routes: any) {
    this.routeResolver = routes;
    this.escalation = new DecisionEscalationService(this.store as any, this.authority, this.notifier,
      (actor, response) => this.decisions.resolveAs(actor, response), () => undefined, () => this.now);
    const lateAnswers = new LateDecisionAnswerHandler(this.store as any, { send: async(channel, message) => {
      this.chatAnswerWakes.push({ channel, type: message.type }); return true;
    } }, {
      send: async(jobId, taskIndex, message) => { this.askerMessages.push({ jobId, taskIndex, message }); return true },
    });
    this.decisions = new DecisionService(lateAnswers, {
      decisions: this.store as any, pendingDecisions: this.store as any,
      routeResolver: routes, authorityPolicy: this.authority, holderNotifier: this.notifier,
      escalation: this.escalation as any,
    });
  }

  async askQuestion() {
    return this.decisions.requestQuestion({
      conversationId: 'asker', channel: 'chat', title: 'Which option?',
      questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }],
    });
  }
}

const agent = (threadId: string, agentId: string, jobId?: string): DecisionRouteEntry => ({
  threadId, channel: 'chat', agentId, ...(jobId ? { jobId, taskIndex: 0 } : {}), kind: 'agent',
});
const human: DecisionRouteEntry = { threadId: 'root-chat', channel: 'chat', agentId: 'human', kind: 'human' };
const question = (id: string, route: NonNullable<DecisionRecord['route']>, conversationId = 'asker'): DecisionRecord => ({
  id, conversationId, channel: 'chat', title: 'Which option?', kind: 'question', status: 'pending', attention: 'active',
  createdAt: 1, expiresAt: 1_000_000, questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }], route,
});

describe('DecisionEscalationService', () => {
  it('returns a saved question receipt while the hidden parent wake is still running', async() => {
    // risk: liveness — a slow manager turn must not hold an asker inside ask_user_question.
    const chain = [agent('parent-thread', 'manager', 'parent-job'), human];
    const harness = new EscalationHarness(new FixedRouteResolver(chain));
    const child: AgentJobTaskTarget = { jobId: 'child-job', taskIndex: 2, jobStatus: 'running', taskStatus: 'running', threadId: 'asker', parentThreadId: 'parent-thread' };
    harness.store.askerTask = child;
    let release!: () => void;
    harness.delivery.deliveryGate = new Promise<void>(resolve => { release = resolve });
    const requesting = harness.decisions.requestQuestion({ conversationId: 'asker', channel: 'chat', title: 'Choose?',
      questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await vi.waitFor(() => expect(harness.delivery.jobMessages).toHaveLength(1));
      const result = await Promise.race([requesting, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 100) })]);
      expect(result).not.toBeNull();
      expect(result).toMatchObject({ record: { status: 'pending', payload: { askerJobId: 'child-job', askerTaskIndex: '2' } } });
      expect(harness.delivery.jobMessages[0]).toMatchObject({ jobId: 'parent-job', taskIndex: 0, waitForWake: false, messageKind: 'decision' });
      expect(child.taskStatus).toBe('running');
    } finally {
      if (timer) clearTimeout(timer);
      release();
      await requesting;
    }
  });

  it('routes a hidden child question to its direct parent and returns that ancestor answer to the exact asker task', async() => {
    // risk: liveness and routing — no visible chat header is required to reach the direct manager or wake the child task.
    const child: AgentJobTaskTarget = { jobId: 'child-job', taskIndex: 3, jobStatus: 'running', taskStatus: 'running', threadId: 'child-thread',
      parentThreadId: 'parent-thread', parentChannel: 'parent-channel', agentId: 'worker', spawnMode: 'async' };
    const parent: AgentJobTaskTarget = { jobId: 'parent-job', taskIndex: 1, jobStatus: 'running', taskStatus: 'running', threadId: 'parent-thread',
      parentThreadId: 'root-thread', parentChannel: 'root-channel', agentId: 'manager' };
    const tasks = new Map<string, AgentJobTaskTarget>([['child-thread', child], ['parent-thread', parent]]);
    const harness = new EscalationHarness(new DecisionRouteResolver({ taskForThread: async thread => tasks.get(thread) ?? null }));
    harness.store.askerTask = child;
    const requested = await harness.decisions.requestQuestion({ conversationId: 'child-thread', channel: 'child-channel', title: 'Choose a route?',
      questions: [{ question: 'Which route?', options: [{ label: 'A' }, { label: 'B' }] }] });
    await vi.waitFor(() => expect(harness.delivery.jobMessages).toHaveLength(1));
    const record = await harness.store.findById(requested.record.id);
    expect(record?.route?.chain[0]).toMatchObject({ threadId: 'parent-thread', channel: 'parent-channel', jobId: 'parent-job', taskIndex: 1, kind: 'agent' });
    expect(harness.delivery.jobMessages[0].message).toContain(`[Decision from worker (decision ${ record?.id })]`);

    await expect(harness.decisions.answerAsAgent('parent-thread', requested.record.id, 'answer', [{ question: 'Which route?', selected: ['B'] }]))
      .resolves.toMatchObject({ settled: true, conversationId: 'child-thread', late: true });
    expect(await harness.store.findById(requested.record.id)).toMatchObject({ status: 'answered', answerDelivery: 'delivered',
      answeredBy: { kind: 'agent', threadId: 'parent-thread' }, answers: [{ question: 'Which route?', selected: ['B'] }] });
    expect(harness.askerMessages).toEqual([{ jobId: 'child-job', taskIndex: 3, message: expect.stringContaining('Which route?: B') }]);
    expect(harness.chatAnswerWakes).toEqual([]);
  });

  it('allows any persisted ancestor to answer a human-only task question; the first answer wins', async() => {
    // risk: permissions and concurrency — task labels and former holder position cannot block an ancestor, and a second answer cannot replace the winner.
    const chain = [agent('parent-thread', 'manager', 'parent-job'), agent('root-thread', 'root-agent', 'root-job'), human];
    const child: AgentJobTaskTarget = { jobId: 'child-job', taskIndex: 0, jobStatus: 'running', taskStatus: 'running', threadId: 'asker' };
    const harness = new EscalationHarness(new FixedRouteResolver(chain));
    harness.store.askerTask = child;
    const requested = await harness.decisions.requestQuestion({ conversationId: 'asker', channel: 'chat', title: 'Sign in?',
      payload: { decisionAuthority: 'human' }, questions: [{ question: 'Sign in to the vault?', task: true, options: [{ label: 'Done' }] }] });

    const competing = await Promise.all([
      harness.decisions.answerAsAgent('parent-thread', requested.record.id, 'answer', [{ question: 'Sign in to the vault?', selected: ['Done'] }]),
      harness.decisions.answerAsAgent('root-thread', requested.record.id, 'answer', [{ question: 'Sign in to the vault?', selected: ['Done'] }]),
    ]);
    expect(competing.filter(result => result.settled)).toHaveLength(1);
    const winner = (await harness.store.findById(requested.record.id))!;
    expect(winner.status).toBe('answered');
    expect(['parent-thread', 'root-thread']).toContain(winner.answeredBy?.kind === 'agent' ? winner.answeredBy.threadId : '');
    expect(harness.askerMessages).toHaveLength(1);
  });

  it('lets an ancestor approve an approval without a live waiter despite its human-only label', async() => {
    // risk: authorization — any persisted ancestor can settle a saved approval; authority is the route, not a human-only flag or local waiter.
    const chain = [agent('parent-thread', 'manager', 'parent-job'), agent('root-thread', 'root-agent', 'root-job'), human];
    const harness = new EscalationHarness(new FixedRouteResolver(chain));
    const approval: DecisionRecord = { id: 'approval-1', conversationId: 'asker', channel: 'chat', title: 'Allow action?', kind: 'approval',
      status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000, payload: { decisionAuthority: 'human' },
      route: { authority: 'any', chain, holderIndex: 0, holderSince: 100, history: [] } };
    harness.store.put(approval);

    await expect(harness.decisions.answerAsAgent('root-thread', approval.id, 'approve'))
      .resolves.toMatchObject({ settled: true, conversationId: 'asker' });
    expect(await harness.store.findById(approval.id)).toMatchObject({ status: 'approved', answeredBy: { kind: 'agent', threadId: 'root-thread' } });
    await expect(harness.decisions.answerAsAgent('parent-thread', approval.id, 'deny'))
      .resolves.toMatchObject({ settled: false });
  });

  it('accepts a human Decide answer for a live delegated asker and queues it to that task', async() => {
    // risk: delegated delivery — a human answer reaches the asking job without a chat-origin preflight or an open tab.
    const child: AgentJobTaskTarget = { jobId: 'child-job', taskIndex: 2, jobStatus: 'running', taskStatus: 'parked', threadId: 'asker' };
    const harness = new EscalationHarness(new FixedRouteResolver([agent('parent-thread', 'manager', 'parent-job'), human]));
    harness.store.askerTask = child;
    const requested = await harness.decisions.requestQuestion({ conversationId: 'asker', channel: 'chat', title: 'Choose?',
      questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] });

    await expect(harness.decisions.resolveAs({ kind: 'human' }, { id: requested.record.id, conversationId: 'asker', action: 'answered',
      answers: [{ question: 'Which?', selected: ['A'] }] })).resolves.toMatchObject({ settled: true });
    expect(harness.askerMessages).toHaveLength(1);
    expect(harness.askerMessages[0]).toMatchObject({ jobId: 'child-job', taskIndex: 2 });
    expect(harness.askerMessages[0].message).toContain('Answer: A');
    expect(harness.chatAnswerWakes).toEqual([]);
  });
});

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'crypto';

import { postgresClient } from '../database/PostgresClient';
import { PendingDecisionRepository } from '../repositories/PendingDecisionRepository';
import { HumanDecisionRepository } from '../app/Repositories/HumanDecisionRepository';
import { ToolApprovalPolicyRepository } from '../app/Repositories/ToolApprovalPolicyRepository';
import { ConversationHistoryModel } from '../database/models/ConversationHistoryModel';
import { getWebSocketClientService } from './WebSocketClientService';
import { LateDecisionAnswerHandler } from './LateDecisionAnswerHandler';
import { LazyLateAnswerMessageSender } from './LazyLateAnswerMessageSender';
import { DecisionAuthorityPolicy } from './DecisionAuthorityPolicy';
import { DecisionRouteResolver } from './DecisionRouteResolver';
import { DecisionAskerWaiter, type DecisionQuestionAskerWaiter } from './DecisionAskerWaiter';
import { DecisionEscalationService } from './DecisionEscalationService';
import { DecisionHolderNotifier } from './DecisionHolderNotifier';
import { DecisionParentFyiNotifier } from './DecisionParentFyiNotifier';
import { RoutedQuestionAnswerRecovery } from './RoutedQuestionAnswerRecovery';
import { DecisionChatCardComposer, type DecisionChatCard } from './DecisionChatCard';
import { DecisionCardTargetResolver } from './DecisionCardTargetResolver';
import { DecisionChatCardWriter } from './DecisionChatCardWriter';
import { DecisionCardBackfill, type DecisionCardBackfillStore } from './DecisionCardBackfill';
import { DecisionChatCardOutboxRepository } from '../repositories/DecisionChatCardOutboxRepository';
import type { DecisionActor, DecisionAgentAction, DecisionOutcome, DecisionRecord, DecisionResponse, DecisionRouteHistoryEntry } from '@pkg/shared/decisions';
import type { DecisionSettlementStatus, DecisionTransitionActor } from '../repositories/DecisionRouteTransitionSqlBuilder';

export interface BlockerDecisionInput {
  conversationId: string;
  channel: string;
  jobId: string;
  taskIndex: number;
  label: string;
  blockers: string[];
  blockersChanged: boolean;
}

/** Durable human requests retain their context after execution waiters expire.
 * Late question answers enter the original chat mailbox; expired approvals fail closed.
 * No tool arguments or credentials are copied into cloud snapshots.
 *
 * This is the only creator of human decisions and their chat cards. request and
 * requestQuestion save the Decide row together with its one chat-card outbox
 * entry (same id) and deliver that card; callers receive receipts and never
 * emit a card of their own.
 */
export class DecisionService {
  private readonly pendingDecisions: PendingDecisionRepository;
  private readonly lateAnswerHandler: LateDecisionAnswerHandler;
  private readonly decisions: HumanDecisionRepository;
  private readonly approvalPolicies: ToolApprovalPolicyRepository;
  private readonly authorityPolicy: DecisionAuthorityPolicy;
  private readonly routeResolver: DecisionRouteResolver;
  private readonly askerWaiter: DecisionQuestionAskerWaiter;
  private readonly parentFyiNotifier: DecisionParentFyiNotifier;
  private readonly cardTargets: DecisionCardTargetResolver;
  private readonly cardWriter: DecisionChatCardWriter;
  private readonly cardBackfill: DecisionCardBackfill;
  private readonly cardComposer = new DecisionChatCardComposer();
  private readonly escalation: Pick<DecisionEscalationService, 'start' | 'reconcile' | 'answerAsAgent' | 'answerAsHuman' | 'authorize' | 'passFromResolveAs' | 'historyForAction'>;

  constructor(
    lateAnswerHandler?: LateDecisionAnswerHandler,
    repositories: {
      decisions?: HumanDecisionRepository;
      approvalPolicies?: ToolApprovalPolicyRepository;
      pendingDecisions?: PendingDecisionRepository;
      authorityPolicy?: DecisionAuthorityPolicy;
      routeResolver?: DecisionRouteResolver;
      askerWaiter?: DecisionQuestionAskerWaiter;
      escalation?: DecisionService['escalation'];
      holderNotifier?: DecisionHolderNotifier;
      parentFyiNotifier?: DecisionParentFyiNotifier;
      cardTargets?: DecisionCardTargetResolver;
      cardWriter?: DecisionChatCardWriter;
      /** Where live decisions without a chat card are found and given one; defaults to the card outbox table. */
      cardBackfillStore?: DecisionCardBackfillStore;
    } = {},
  ) {
    this.pendingDecisions = repositories.pendingDecisions ?? new PendingDecisionRepository(postgresClient);
    this.decisions = repositories.decisions ?? new HumanDecisionRepository(postgresClient);
    this.approvalPolicies = repositories.approvalPolicies ?? new ToolApprovalPolicyRepository(postgresClient);
    this.authorityPolicy = repositories.authorityPolicy ?? new DecisionAuthorityPolicy();
    this.routeResolver = repositories.routeResolver ?? new DecisionRouteResolver(this.pendingDecisions);
    this.askerWaiter = repositories.askerWaiter ?? new DecisionAskerWaiter();
    this.parentFyiNotifier = repositories.parentFyiNotifier ?? new DecisionParentFyiNotifier(undefined, this.authorityPolicy);
    this.cardTargets = repositories.cardTargets ?? new DecisionCardTargetResolver(this.pendingDecisions);
    const outbox = new DecisionChatCardOutboxRepository(postgresClient);
    this.cardWriter = repositories.cardWriter ?? new DecisionChatCardWriter(outbox, async() => getWebSocketClientService());
    this.cardBackfill = new DecisionCardBackfill(repositories.cardBackfillStore ?? outbox, this.cardComposer, this.cardTargets);
    this.lateAnswerHandler = lateAnswerHandler ?? new LateDecisionAnswerHandler(
      this.pendingDecisions,
      { find: conversationId => this.pendingDecisions.findConversation(conversationId) },
      new LazyLateAnswerMessageSender(() => getWebSocketClientService()),
    );
    this.escalation = repositories.escalation ?? new DecisionEscalationService({
      findById: id => this.pendingDecisions.findById(id),
      openRoutedQuestions: async() => await this.pendingDecisions.openRoutedQuestions?.() ?? [],
      claimHolder: (id, index, actor, patch) => this.pendingDecisions.claimHolder(id, index, actor, patch),
      advanceHolder: (id, index, actor, patch, history, deadlineNow) => this.pendingDecisions.advanceHolder(id, index, actor, patch, history, deadlineNow),
      settleAs: (id, index, actor, status, patch, history) => this.pendingDecisions.settleAs(id, index, actor, status, patch, history),
    }, this.routeResolver, this.authorityPolicy, repositories.holderNotifier ?? new DecisionHolderNotifier(),
    (actor, response) => this.resolveAs(actor, response), record => this.changed(record));
  }
  private readonly session = randomUUID();
  private readonly listeners = new Set<(record: DecisionRecord) => void>();
  subscribe(listener: (record: DecisionRecord) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private changed(record: DecisionRecord): void {
    const entry = this.waiting.get(record.id);
    if (entry) entry.record = record;
    for (const listener of this.listeners) { try { listener(record) } catch { /* persistence remains authoritative */ } }
  }
  private readonly waiting = new Map<string, {
    record:  DecisionRecord;
    settle:  (outcome: DecisionOutcome) => void;
    timer:   ReturnType<typeof setTimeout>;
    busy:    boolean;
    cleanup: () => void;
  }>();
  private readonly publishApprovalQueues = new Map<string, Promise<void>>();

  /** Keep approval persistence and transcript-time waiter reconciliation in one order. */
  private approvalLifecycle: Promise<void> = Promise.resolve();

  private withApprovalLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.approvalLifecycle.then(operation);
    this.approvalLifecycle = pending.then(() => undefined, () => undefined);
    return pending;
  }

  /** The one chat card for a new decision, placed in its nearest human-visible conversation. */
  private async cardFor(record: DecisionRecord): Promise<DecisionChatCard> {
    return this.cardComposer.compose(record, await this.cardTargets.resolve(record));
  }

  /**
   * Put a saved card in its chat now without holding up the caller's receipt.
   * A failed or slow send stays in the outbox for replay.
   */
  private deliverCard(card: DecisionChatCard): void {
    void this.cardWriter.deliver(card).catch(() => false);
  }

  /** Retry undelivered decision cards, optionally only those shown in one conversation. */
  async replayCards(conversationId?: string): Promise<string[]> {
    try { return await this.cardWriter.replay(conversationId) } catch { return [] }
  }

  /**
   * Give every live decision without a chat card (one saved before the card
   * outbox existed) its one card. Settled history is left alone; replay then
   * delivers the new entries.
   */
  private async backfillCards(): Promise<void> {
    try { await this.cardBackfill.run() } catch { /* The next sweep retries. */ }
  }

  /** The card a reused live question is missing, created now; undefined when it already has one. */
  private async ensureCard(record: DecisionRecord): Promise<DecisionChatCard | undefined> {
    try { return await this.cardBackfill.ensure(record) } catch { return undefined }
  }

  private questionWrites = Promise.resolve();
  private blockerWrites = Promise.resolve();

  /** Create, keep, or withdraw the one live decision representing a task's latest blocker. */
  reconcileBlockerDecision(input: BlockerDecisionInput): Promise<void> {
    const operation = this.blockerWrites.then(() => this.applyBlockerDecision(input));
    this.blockerWrites = operation.then(() => undefined, () => undefined);
    return operation;
  }

  /** Current blocker decisions are the authoritative source for fleet Blocked state. */
  async openBlockerTaskKeys(jobIds: string[]): Promise<Set<string>> {
    return await this.pendingDecisions.openBlockerTaskKeys?.(jobIds) ?? new Set();
  }

  private async applyBlockerDecision(input: BlockerDecisionInput): Promise<void> {
    const latest = await this.pendingDecisions.latestBlockerForTask?.(input.jobId, input.taskIndex);
    const isOpen = !!latest && ['pending', 'deferred'].includes(latest.status) &&
      latest.attention !== 'answered' && latest.attention !== 'dismissed';
    const text = input.blockers.join('; ');

    if (input.blockers.length === 0) {
      if (latest && isOpen) {
        const withdrawn = await this.pendingDecisions.dismissBlockerForTask?.(latest.id, input.jobId, input.taskIndex);
        if (withdrawn) this.changed(withdrawn);
      }
      return;
    }

    // Retry publication when a prior report persisted its check-in but failed
    // before its decision row was saved. A matching answered decision is still
    // terminal: retries must not reopen a question the parent already answered.
    if (!input.blockersChanged) {
      if (latest?.payload?.blockerText === text) {
        if (isOpen && latest.route?.authority === 'any' && latest.route.deliveredAt == null) {
          await this.escalation.start(latest);
        }
        return;
      }
    }

    // A changed blocker replaces the old obligation with a fresh decision id.
    if (latest && isOpen) {
      const withdrawn = await this.pendingDecisions.dismissBlockerForTask?.(latest.id, input.jobId, input.taskIndex);
      if (withdrawn) this.changed(withdrawn);
    }

    const title = `Blocker from ${ input.label } (job ${ input.jobId } task ${ input.taskIndex })`;
    await this.requestQuestion({
      conversationId: input.conversationId,
      channel: input.channel,
      title,
      questions: [{
        question: `${ input.label } reported a blocker for job ${ input.jobId }, task ${ input.taskIndex }: ${ text }\n\nReply with agents/answer_decision; any selected text, including free text, is delivered to the worker.`,
        header: 'Worker blocker',
        options: [{ label: 'Acknowledged; continue' }],
      }],
      payload: {
        blockerDecision: 'true',
        blockerJobId: input.jobId,
        blockerTaskIndex: String(input.taskIndex),
        blockerText: text,
      },
    }, undefined, { reuseOpenQuestion: false, parkAsker: false });
  }

  /** Human questions outlive tool transports; answers always use the durable mailbox. */
  requestQuestion(input: Pick<DecisionRecord, 'conversationId' | 'channel' | 'title' | 'questions'> & Partial<Pick<DecisionRecord, 'payload'>>, signal?: AbortSignal,
    options: { reuseOpenQuestion?: boolean; parkAsker?: boolean } = {}): Promise<{ record: DecisionRecord; reused: boolean; parked?: boolean }> {
    const operation = this.questionWrites.then(async() => {
      if (signal?.aborted) throw new Error('Request cancelled');
      if (!input.conversationId || !input.channel || !input.questions?.length) throw new Error('A question requires its original conversation and options.');
      // Every question offers options, or is an open-text question answered in the human's own words.
      if (input.questions.some(question => !question?.question?.trim() || (question.freeText !== true && !question.options?.length))) {
        throw new Error('Each question needs its text and options, or must be an open-text question.');
      }
      const asker = await this.pendingDecisions.taskForThread?.(input.conversationId);
      const existing = options.reuseOpenQuestion === false ? undefined : await this.pendingDecisions.findOpenQuestion(input);
      if (existing) {
        const parked = options.parkAsker !== false && existing.attention !== 'answered' && await this.askerWaiter.parkQuestionAsker(asker, existing.id);
        const startEscalation = existing.kind === 'question' && existing.route?.authority === 'any' && existing.route.chain[existing.route.holderIndex]?.kind === 'agent';
        // A question saved before the card outbox may have no chat card; reusing it must still show it in chat.
        const card = await this.ensureCard(existing);
        return { record: existing, reused: true, startEscalation, ...(card ? { card } : {}), ...(parked ? { parked: true } : {}) };
      }
      const relatedConversationIds = await this.pendingDecisions.ancestry(input.conversationId);
      if (signal?.aborted) throw new Error('Request cancelled');
      const now = Date.now();
      const candidate = { ...input, kind: 'question' as const };
      const authority = this.authorityPolicy.classify(candidate);
      const chain = authority === 'any' ? await this.routeResolver.resolve(input.conversationId, input.channel) : [];
      const route = authority === 'any' && chain.some(entry => entry.kind === 'agent')
        ? { authority, chain, holderIndex: 0, holderSince: now, history: [] }
        : undefined;
      const record: DecisionRecord = {
        ...input,
        ...(asker ? { requestedBy: { agentId: asker.agentId || asker.label || 'agent', label: asker.label, jobId: asker.jobId, taskIndex: asker.taskIndex } } : {}),
        relatedConversationIds,
        ...(route ? { route } : {}),
        kind: 'question', id: randomUUID(), status: 'pending', attention: 'active', createdAt: now,
        expiresAt: now + 30 * 60_000, payload: {
          ...input.payload,
          ...(asker ? { askerJobId: asker.jobId, askerTaskIndex: String(asker.taskIndex) } : {}),
          answerRoute: 'inbox',
        },
      };
      const card = await this.cardFor(record);
      await this.decisions.insert(record, this.session, card);
      await this.parentFyiNotifier.notify(record);
      const parked = options.parkAsker === false ? false : await this.askerWaiter.parkQuestionAsker(asker, record.id);
      const startEscalation = record.route?.authority === 'any' && record.route.chain[record.route.holderIndex]?.kind === 'agent';
      return { record, reused: false, startEscalation, card, ...(parked ? { parked: true } : {}) };
    });
    this.questionWrites = operation.then(() => undefined, () => undefined);
    return operation.then(async({ record, reused, startEscalation, parked, card }: { record: DecisionRecord; reused: boolean; startEscalation: boolean; parked?: boolean; card?: DecisionChatCard }) => {
      let current = record;
      if (startEscalation) {
        await this.escalation.start(record);
        current = await this.pendingDecisions.findById(record.id) ?? record;
      }
      this.changed(current);
      if (card) this.deliverCard(card);
      return { record: current, reused, ...(parked ? { parked: true } : {}) };
    });
  }

  async request(input: Omit<DecisionRecord, 'id' | 'status' | 'createdAt' | 'expiresAt'>, timeoutMs = 30 * 60_000, signal?: AbortSignal) {
    if (input.kind === 'approval' && typeof input.payload?.filesPublishRequestId === 'string' && input.payload.filesPublishRequestId.length > 0) {
      return this.requestPublishApproval(input, timeoutMs, signal);
    }
    return this.createRequest(input, timeoutMs, signal);
  }

  private async createRequest(input: Omit<DecisionRecord, 'id' | 'status' | 'createdAt' | 'expiresAt'>, timeoutMs: number, signal?: AbortSignal) {
    if (signal?.aborted) throw new Error('Request cancelled');
    if (!input.conversationId || !input.channel) throw new Error('Approval requires the original conversation. No action was executed.');
    const now = Date.now();
    const relatedConversationIds = await this.pendingDecisions.ancestry(input.conversationId);
    const record: DecisionRecord = {
      ...input, relatedConversationIds,
      id: randomUUID(), status: 'pending', attention: 'active', createdAt: now, expiresAt: now + timeoutMs,
    };
    let settle!: (value: DecisionOutcome) => void;
    const result = new Promise<DecisionOutcome>(resolve => { settle = resolve });
    const abort = () => { this.expire(record.id) };
    const card = await this.cardFor(record);
    const register = async() => {
      await this.decisions.insert(record, this.session, card);
      await this.parentFyiNotifier.notify(record);
      const timer = setTimeout(() => { this.expire(record.id) }, timeoutMs);
      timer.unref?.();
      this.waiting.set(record.id, { record, settle, timer, busy: false, cleanup: () => signal?.removeEventListener('abort', abort) });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      else this.changed(record);
    };
    if (input.kind === 'approval' && !input.payload?.filesPublishRequestId) await this.withApprovalLifecycle(register);
    else await register();
    this.deliverCard(card);
    return { record, result };
  }

  async listForConversation(conversationId: string, before?: { at: number; id: string }): Promise<DecisionRecord[]> {
    if (!conversationId || conversationId.length > 300) throw new Error('A conversation is required.');
    await this.reconcileExpired();
    await this.pendingDecisions.preserveAncestry(conversationId);
    // reconcileExpired above gave live decisions their missing cards; retry any card that has not reached this conversation yet.
    await this.replayCards(conversationId);
    return this.reconcileVisibleApprovals(await this.pendingDecisions.listForConversation(conversationId, before));
  }

  async listTranscriptDecisions(conversationId: string, ids: string[]): Promise<DecisionRecord[]> {
    if (typeof conversationId !== 'string' || !conversationId || conversationId.length > 300 ||
        !Array.isArray(ids) || ids.length > 500 || ids.some(id => typeof id !== 'string' || !id || id.length > 300)) {
      throw new Error('A conversation and valid request IDs are required.');
    }
    // Resolve ownership first. Caller-supplied IDs must not expire records outside this transcript.
    return this.reconcileVisibleApprovals(await this.pendingDecisions.listTranscriptDecisions(conversationId, ids));
  }

  private async reconcileVisibleApprovals(records: DecisionRecord[]): Promise<DecisionRecord[]> {
    const approvals = records.filter(record => record.kind === 'approval' && !record.payload?.filesPublishRequestId &&
      ['pending', 'deferred'].includes(record.status));
    if (approvals.length === 0) return records;
    return this.withApprovalLifecycle(async() => {
      const expired = await this.decisions.expireUnavailableApprovals(this.session, approvals.map(record => record.id), [...this.waiting.keys()]);
      if (expired.length === 0) return records;
      const expiredById = new Map(expired.map(record => [record.id, record]));
      for (const record of expired) this.changed(record);
      return records.map(record => expiredById.get(record.id) ?? record);
    });
  }

  /** Bounded history for the human root transcript; exact stored ancestry excludes unrelated chats. */
  async listTranscriptHistory(conversationId: string): Promise<DecisionRecord[]> {
    if (typeof conversationId !== 'string' || !conversationId || conversationId.length > 300) throw new Error('A conversation is required.');
    // listForConversation snapshots live ancestry before this history request; do not repeat that recursive scan.
    return this.pendingDecisions.listDescendantTranscriptHistory(conversationId, 1_000);
  }

  async dismiss(id: string, conversationId: string): Promise<{ settled: boolean }> {
    const entry = this.waiting.get(id);
    if (entry?.busy) return { settled: false };
    if (entry) entry.busy = true;
    try {
      const record = await this.pendingDecisions.dismiss(id, conversationId);
      if (!record) return { settled: false };
      if (entry) entry.record = record;
      this.changed(record);
      return { settled: true };
    } finally { if (entry) entry.busy = false; }
  }

  /** Expire overdue requests and announce each one, so Files and the asker hear about it. */
  async reconcileExpired(): Promise<void> {
    for (const record of await this.pendingDecisions.expireOpenDecisions(this.session, Date.now())) this.changed(record);
    await new RoutedQuestionAnswerRecovery(this.pendingDecisions, this.lateAnswerHandler, record => this.changed(record)).reconcile();
    await this.escalation.reconcile();
    // Startup and every sweep give live decisions their missing cards, then retry undelivered cards.
    await this.backfillCards();
    await this.replayCards();
  }

  async pendingAnswerTargets(locallyOwnedThreads: string[] = []) {
    for (const record of await this.pendingDecisions.recoverInterruptedAnswers(locallyOwnedThreads)) this.changed(record);
    return this.pendingDecisions.pendingAnswerTargets();
  }

  async startAnswers(inputs: { id: string; attempt: string }[], conversationId: string): Promise<string[]> { return this.pendingDecisions.startAnswers(inputs, conversationId) }
  async finishAnswers(inputs: { id: string; attempt: string }[], conversationId: string, completed: boolean): Promise<void> {
    for (const record of await this.pendingDecisions.finishAnswers(inputs, conversationId, completed)) this.changed(record);
  }

  async find(id: string): Promise<DecisionRecord | undefined> { return this.pendingDecisions.findById(id) }

  async pendingApprovalForPayload(key: string, value: string): Promise<DecisionRecord | undefined> {
    return this.pendingDecisions.findApproval(this.session, key, value, Date.now());
  }

  /** Create a durable publish approval and supersede older pending drafts for that file. */
  async requestPublishApproval(input: Omit<DecisionRecord, 'id' | 'status' | 'createdAt' | 'expiresAt'>, timeoutMs = 7 * 24 * 60 * 60_000, signal?: AbortSignal) {
    const fileId = input.payload?.fileId;
    const versionId = input.payload?.versionId;
    if (typeof fileId !== 'string' || !fileId || typeof versionId !== 'string' || !versionId || input.kind !== 'approval') {
      throw new Error('A Files publish approval requires its file and version.');
    }
    return this.serializePublishApproval(fileId, async() => {
      const receipt = await this.createRequest(input, timeoutMs, signal);
      const pending = await this.pendingDecisions.openPublishApprovalsForFile(fileId);
      const versionLabel = typeof input.payload?.draftVersionLabel === 'string' ? input.payload.draftVersionLabel : 'draft';
      for (const older of pending) {
        await this.supersedePublishApproval(older, {
          decisionId: receipt.record.id,
          versionId,
          versionLabel,
        });
      }
      return receipt;
    });
  }

  /** Called only by FilesPublishDecisionApplier after the Files action result is known. */
  async recordPublishOutcome(id: string, status: 'published' | 'failed', error?: string): Promise<boolean> {
    const current = await this.pendingDecisions.findById(id);
    if (!current || !this.isPublishApproval(current) || current.status !== 'approved') return false;
    const previousOutcome = current.payload?.publishOutcome;
    const previousState = previousOutcome && typeof previousOutcome === 'object'
      ? (previousOutcome as Record<string, unknown>).state
      : undefined;
    if (previousState === 'published' || current.payload?.publishApprovalStatus === 'published') return status === 'published';
    if (previousState !== undefined && previousState !== 'failed') return false;
    const failure = error ?? 'Files could not confirm publication.';
    const at = Date.now();
    const payload = {
      ...current.payload,
      publishApprovalStatus: status,
      publishOutcome: { state: status, at, ...(status === 'failed' ? { error: failure } : {}) },
    };
    if (status === 'failed') payload.error = failure;
    else delete payload.error;
    const next: DecisionRecord = {
      ...current,
      payload,
      error: status === 'failed' ? failure : null,
    };
    if (!await this.decisions.updatePublishOutcome?.(id, next)) {
      const latest = await this.pendingDecisions.findById(id);
      const latestState = latest?.payload?.publishOutcome && typeof latest.payload.publishOutcome === 'object'
        ? (latest.payload.publishOutcome as Record<string, unknown>).state
        : undefined;
      return latest?.status === 'approved' && (latestState === status || latest?.payload?.publishApprovalStatus === status);
    }
    this.changed(next);
    return true;
  }

  private async serializePublishApproval<T>(fileId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.publishApprovalQueues.get(fileId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve });
    const tail = previous.then(() => gate);
    this.publishApprovalQueues.set(fileId, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.publishApprovalQueues.get(fileId) === tail) this.publishApprovalQueues.delete(fileId);
    }
  }

  private async supersedePublishApproval(older: DecisionRecord, newer: { decisionId: string; versionId: string; versionLabel: string }): Promise<void> {
    const current = await this.pendingDecisions.findById(older.id);
    const now = Date.now();
    if (!current || !this.isPublishApproval(current) || !['pending', 'deferred'].includes(current.status)
        || current.expiresAt <= now || current.payload?.versionId === newer.versionId) return;
    const next: DecisionRecord = {
      ...current,
      status: 'denied',
      attention: 'answered',
      settledAt: now,
      settledBy: 'system',
      payload: { ...current.payload, publishApprovalStatus: 'superseded', supersededBy: newer },
    };
    if (await this.decisions.settleDurablePublish(current.id, 'denied', next, now)) {
      this.changed(next);
      this.releasePublishApprovalWaiter(next);
    }
  }

  private isPublishApproval(record: DecisionRecord): boolean {
    return record.kind === 'approval' && typeof record.payload?.filesPublishRequestId === 'string'
      && record.payload.filesPublishRequestId.length > 0;
  }

  private async resolvePublishApproval(record: DecisionRecord, response: DecisionResponse, actor: DecisionActor,
    entry = this.waiting.get(response.id)): Promise<{ settled: boolean; conversationId?: string; reason?: string }> {
    const fileId = record.payload?.fileId;
    if (typeof fileId !== 'string' || !fileId) return this.settlePublishApproval(record, response, actor, entry);
    return this.serializePublishApproval(fileId, async() => {
      const current = await this.pendingDecisions.findById(response.id);
      if (!current || current.conversationId !== response.conversationId) return { settled: false, reason: 'Request is no longer waiting.' };
      return this.settlePublishApproval(current, response, actor, this.waiting.get(response.id) ?? entry);
    });
  }

  private async settlePublishApproval(record: DecisionRecord, response: DecisionResponse, actor: DecisionActor,
    entry = this.waiting.get(response.id)): Promise<{ settled: boolean; conversationId?: string; reason?: string }> {
    if (response.action === 'approved' && record.status === 'approved' || response.action === 'denied' && record.status === 'denied') {
      return { settled: true, conversationId: record.conversationId, reason: 'This decision was already settled.' };
    }
    if (record.payload?.publishApprovalStatus === 'superseded' && response.action === 'approved') {
      return { settled: false, reason: 'This draft was replaced by a newer draft. Request publication of the latest version.' };
    }
    if (!['approved', 'denied'].includes(response.action)) throw new Error('Choose approve or deny');
    if (!['pending', 'deferred'].includes(record.status)) {
      return { settled: false, reason: record.status === 'expired'
        ? 'This request expired. Ask for a fresh request in the original conversation.'
        : 'This publish approval was already settled.' };
    }
    const action: 'approved' | 'denied' = response.action as 'approved' | 'denied';
    const now = Date.now();
    if (now >= record.expiresAt) {
      await this.reconcileExpired();
      return { settled: false, reason: 'This request expired. Ask for a fresh request in the original conversation.' };
    }
    const submittedNote = typeof response.note === 'string' ? response.note.slice(0, 2000) : '';
    const note = submittedNote.trim() ? submittedNote : '';
    const next: DecisionRecord = {
      ...record,
      status: action,
      answeredBy: actor,
      attention: 'answered',
      settledAt: now,
      settledBy: 'human',
      note: note || null,
      payload: {
        ...record.payload,
        publishApprovalStatus: action === 'approved' ? 'pending' : 'declined',
        ...(note ? { note } : {}),
      },
    };
    if (!await this.decisions.settleDurablePublish(response.id, action, next, now)) {
      const existing = await this.pendingDecisions.findById(response.id);
      if (existing && (action === 'approved' && existing.status === 'approved' || action === 'denied' && existing.status === 'denied')) {
        return { settled: true, conversationId: existing.conversationId, reason: 'This decision was already settled.' };
      }
      if (existing?.payload?.publishApprovalStatus === 'superseded' && action === 'approved') {
        return { settled: false, reason: 'This draft was replaced by a newer draft. Request publication of the latest version.' };
      }
      return { settled: false, reason: 'Request is no longer pending.' };
    }
    this.changed(next);
    if (entry) this.releasePublishApprovalWaiter(next);
    return { settled: true, conversationId: next.conversationId };
  }

  private releasePublishApprovalWaiter(record: DecisionRecord): void {
    const entry = this.waiting.get(record.id);
    if (!entry) return;
    entry.record = record;
    entry.cleanup();
    clearTimeout(entry.timer);
    this.waiting.delete(record.id);
    entry.settle({ status: record.status, answers: [], answeredBy: record.answeredBy, ...(record.note ? { note: record.note } : {}) });
  }

  async list(): Promise<DecisionRecord[]> {
    await this.reconcileExpired();
    return this.decisions.listRecent();
  }

  async resolve(response: DecisionResponse, actor: DecisionActor): Promise<{ settled: boolean; conversationId?: string; reason?: string; late?: boolean; closed?: boolean }> {
    return this.resolveAs(actor, response);
  }

  async answerAsAgent(threadId: string, decisionId: string, action: DecisionAgentAction, answers?: DecisionResponse['answers'], note?: string) {
    return this.escalation.answerAsAgent(threadId, decisionId, action, answers, note);
  }

  async resolveAs(actor: DecisionActor, response: DecisionResponse): Promise<{ settled: boolean; conversationId?: string; reason?: string; late?: boolean; closed?: boolean }> {
    if (!actor || !['human', 'agent'].includes(actor.kind)) throw new Error('A decision actor is required.');
    if (!response || typeof response.id !== 'string' || typeof response.conversationId !== 'string') return { settled: false, reason: 'Request and conversation are required.' };
    const entry = this.waiting.get(response.id);
    const record = actor.kind === 'agent' || !entry
      ? await this.pendingDecisions.findById?.(response.id) ?? entry?.record
      : entry.record;
    if (!record || record.conversationId !== response.conversationId) return { settled: false, reason: 'Request is no longer waiting.' };
    if (entry) entry.record = record;
    if (this.isPublishApproval(record) && actor.kind !== 'human') {
      return { settled: false, reason: 'Only a human can settle a Files publish approval.' };
    }
    const agentHolder = record.kind === 'question' && record.route?.authority === 'any' && record.route.chain[record.route.holderIndex]?.kind === 'agent';
    if (record.kind === 'question' && record.attention === 'answered') return { settled: false, reason: 'This question was already answered.' };
    const agentAction: DecisionAgentAction | undefined = response.action === 'answered' ? 'answer' : response.action === 'passed' ? 'pass' : undefined;
    if (actor.kind === 'agent' && (!agentHolder || !agentAction || !await this.escalation.authorize(record, actor, agentAction))) {
      return { settled: false, reason: 'Only the authorized holder may take that action.' };
    }
    if (!entry && actor.kind === 'human' && agentHolder && response.action === 'answered') {
      return this.escalation.answerAsHuman(record, response, answered => this.lateAnswerHandler.handle(answered, response));
    }
    if (response.action === 'passed') {
      if (entry?.busy) return { settled: false, reason: 'Already answered or unavailable.' };
      if (entry) entry.busy = true;
      try {
        if (actor.kind !== 'agent' || !agentHolder || !await this.escalation.passFromResolveAs(record, actor, response.note)) return { settled: false, reason: 'Decision is no longer held by this agent.' };
        const updated = await this.pendingDecisions.findById?.(record.id);
        if (updated) { if (entry) entry.record = updated; this.changed(updated) }
        return { settled: true, conversationId: record.conversationId };
      } finally { if (entry) entry.busy = false }
    }
    if (this.isPublishApproval(record)) return this.resolvePublishApproval(record, response, actor, entry);
    if (!entry) {
      // Generic approvals authorize one live operation. A durable row without its waiter is history, not authority.
      // Files publish approvals are intentionally durable and remain decidable without an in-memory waiter.
      if (record.kind === 'approval' && actor.kind === 'human' && !record.payload?.filesPublishRequestId &&
          ['pending', 'deferred'].includes(record.status)) {
        const unavailable = await this.decisions.expirePending(record.id);
        if (unavailable) {
          this.changed(unavailable);
          return { settled: false, reason: 'Request is no longer waiting.' };
        }
      }
      if (record.kind === 'question' && (record.status === 'expired' || record.payload?.answerRoute === 'inbox') && response.action === 'answered') {
        const receipt = await this.lateAnswerHandler.handle({ ...record, answeredBy: actor }, response);
        const updated = await this.pendingDecisions.findById(record.id);
        if (updated) this.changed(updated);
        return receipt;
      }
      return { settled: false, reason: 'Request is no longer waiting.' };
    }
    if (entry.busy) {
      return { settled: false, reason: 'Already answered, unavailable, or not this conversation.' };
    }
    entry.busy = true;
    try {
      if (Date.now() >= entry.record.expiresAt) {
        entry.busy = false;
        await this.expire(response.id);
      const expired = entry.record;
      if (expired?.kind === 'question' && expired.status === 'expired' && response.action === 'answered') {
        const receipt = await this.lateAnswerHandler.handle({ ...expired, answeredBy: actor }, response);
        const updated = await this.pendingDecisions.findById?.(expired.id);
        if (updated) this.changed(updated);
        return receipt;
      }
      return { settled: false, reason: 'This request expired. Ask for a fresh request in the original conversation.' };
      }
      const action = response.action;
      if (!['approved', 'denied', 'answered', 'deferred'].includes(action)) throw new Error('Invalid decision');
      if (entry.record.kind === 'question' && !['answered', 'deferred'].includes(action)) throw new Error('Answer the questions');
      if (entry.record.kind === 'approval' && action === 'answered') throw new Error('Choose approve or deny');
      let answers: DecisionOutcome['answers'] = [];
      if (action === 'answered') {
        const questions = entry.record.questions ?? [];
        if (!Array.isArray(response.answers) || response.answers.length !== questions.length) throw new Error('Answer every question');
        answers = questions.map((q, i) => {
          const selected = response.answers![i]?.selected;
          if (!Array.isArray(selected) || !selected.length || (!q.multiSelect && selected.length !== 1) || selected.some(s => typeof s !== 'string' || !s.trim() || s.length > 10000)) throw new Error('Answer could not be recorded.');
          return { question: q.question, selected: selected.map(s => s.trim()) };
        });
      }
      const routeHistory = action === 'deferred' || !entry.record.route ? []
        : this.escalation.historyForAction(entry.record, actor, action, response.note);
      const next: DecisionRecord = {
        ...entry.record, status: action,
        ...(action !== 'deferred' ? { attention: 'answered' as const, answeredBy: actor } : {}),
        ...(answers.length ? { answers } : {}),
        ...(routeHistory.length && entry.record.route ? { route: { ...entry.record.route, history: [...entry.record.route.history, ...routeHistory] } } : {}),
      };
      const { route: _route, ...patch } = next;
      const settled = agentHolder
        ? await this.pendingDecisions.settleAs(response.id, record.route!.holderIndex, actor, action as DecisionSettlementStatus, patch, routeHistory)
        : actor.kind === 'human' && await this.decisions.settle(response.id, action, next, this.session);
      if (!settled) return { settled: false, reason: 'Request is no longer pending.' };
      entry.record = agentHolder ? await this.pendingDecisions.findById?.(response.id) ?? next : next;
      this.changed(entry.record);
      if (action !== 'deferred') {
        entry.cleanup();
        clearTimeout(entry.timer);
        this.waiting.delete(response.id);
        entry.settle({ status: action, answers, answeredBy: actor, ...(actor.kind === 'agent' && actor.note ? { note: actor.note } : {}) });
      }
      return { settled: true, conversationId: entry.record.conversationId };
    } finally { entry.busy = false }
  }

  async expire(id: string): Promise<void> {
    const entry = this.waiting.get(id);
    if (!entry) return;
    if (entry.busy) {
      entry.timer = setTimeout(() => { this.expire(id) }, 100);
      entry.timer.unref?.();
      return;
    }
    entry.busy = true;
    try {
      let result: DecisionRecord; let expiredNow = false;
      if (entry.record.kind === 'question' && entry.record.route?.authority === 'any' && entry.record.route.chain[entry.record.route.holderIndex]?.kind === 'agent') {
        const route = entry.record.route!;
        expiredNow = await this.pendingDecisions.settleAs(id, route.holderIndex, { kind: 'system', threadId: route.chain[route.holderIndex]?.threadId ?? entry.record.conversationId }, 'expired', { status: 'expired' }, []);
        const current = await this.pendingDecisions.findById?.(id);
        if (!expiredNow && current && !['approved', 'denied', 'answered', 'expired'].includes(current.status)) return;
        result = current ?? { ...entry.record, status: 'expired' };
      } else {
        const expired = await this.decisions.expirePending(id);
        if (expired) { result = expired; expiredNow = true; } else {
          const current = await this.pendingDecisions.findById?.(id);
          if (current && !['approved', 'denied', 'answered', 'expired'].includes(current.status)) return;
          result = current ?? { ...entry.record, status: 'expired' };
        }
      }
      this.waiting.delete(id);
      clearTimeout(entry.timer);
      entry.cleanup();
      entry.record = result;
      entry.settle({ status: result.status, answers: result.answers ?? [], answeredBy: result.answeredBy, ...(result.answeredBy?.kind === 'agent' && result.answeredBy.note ? { note: result.answeredBy.note } : {}) });
      if (expiredNow) this.changed(result);
    } catch { /* Keep the waiter available; the durable sweep retries after database recovery. */ }
    finally { entry.busy = false }
  }

  async requiresApproval(toolName: string): Promise<boolean> {
    return this.approvalPolicies.exists(toolName);
  }

  async policies(): Promise<string[]> {
    return this.approvalPolicies.listToolNames();
  }

  async setPolicy(toolName: string, required: boolean): Promise<void> {
    if (required) await this.approvalPolicies.add(toolName);
    else await this.approvalPolicies.remove(toolName);
  }
}
export const decisionService = new DecisionService();

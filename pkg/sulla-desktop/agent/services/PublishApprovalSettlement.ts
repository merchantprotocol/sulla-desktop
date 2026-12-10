// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionActor, DecisionOutcome, DecisionRecord, DecisionResponse } from '@pkg/shared/decisions';
import type { PublishOutcomeWrite } from '../app/Repositories/HumanDecisionRepository';
import { PublishApprovalLabels } from '../tools/files/PublishApprovalLabels';

export type PublishApprovalSupersededBy = { decisionId: string; versionId: string; versionLabel: string };

/** The result Files reported for an approved publish decision. */
export type PublishOutcomeReport =
  | { state: 'published' }
  | { state: 'failed'; error: string; retryable: boolean };

/** human_decisions writes owned by publish approvals. */
export interface PublishApprovalStore {
  settleDurablePublish(id: string, status: string, next: DecisionRecord, now: number): Promise<boolean>;
  updatePublishOutcome(id: string, outcome: PublishOutcomeWrite): Promise<DecisionRecord | undefined>;
  supersedeApprovedPublish(id: string, supersededBy: PublishApprovalSupersededBy, now: number): Promise<DecisionRecord | undefined>;
  markPublishOutcomeDelivered(id: string, state: string, at: number): Promise<boolean>;
  markPublishRejectedInFiles(id: string, at: number): Promise<boolean>;
}

/** human_decisions reads used by publish approvals. */
export interface PublishApprovalLookup {
  findById(id: string): Promise<DecisionRecord | undefined>;
  openPublishApprovalsForFile(fileId: string): Promise<DecisionRecord[]>;
  publishApprovalsToApply(limit: number): Promise<DecisionRecord[]>;
  newerPublishApprovalForFile(fileId: string, createdAt: number, excludeId: string): Promise<DecisionRecord | undefined>;
}

type PublishApprovalInput = Omit<DecisionRecord, 'id' | 'status' | 'createdAt' | 'expiresAt'>;
type SettleReceipt = { settled: boolean; conversationId?: string; reason?: string };

/** What DecisionService lends the settlement: its one creator, its change feed and its live waiters. */
export interface PublishApprovalSettlementHost {
  create(input: PublishApprovalInput, timeoutMs: number, signal?: AbortSignal): Promise<{ record: DecisionRecord; result: Promise<DecisionOutcome> }>;
  changed(record: DecisionRecord): void;
  release(record: DecisionRecord): void;
  reconcileExpired(): Promise<void>;
}

/**
 * The publish-approval half of the decision funnel. DecisionService stays the only public
 * entry point and delegates here; every write is a guarded compare-and-set on human_decisions.
 */
export class PublishApprovalSettlement {
  private static readonly NOTE_MAX = 2000;
  private readonly queues = new Map<string, Promise<void>>();

  constructor(
    private readonly store: PublishApprovalStore,
    private readonly lookup: PublishApprovalLookup,
    private readonly host: PublishApprovalSettlementHost,
    private readonly labels: PublishApprovalLabels = new PublishApprovalLabels(),
  ) {}

  isPublishApproval(record: DecisionRecord): boolean {
    return record.kind === 'approval' && (Boolean(record.payload?.publishBatch)
      || (typeof record.payload?.filesPublishRequestId === 'string' && record.payload.filesPublishRequestId.length > 0));
  }

  /** Create a durable publish approval and supersede older drafts of that file that were never published. */
  async request(input: PublishApprovalInput, timeoutMs: number, signal?: AbortSignal) {
    const fileId = input.payload?.fileId;
    const versionId = input.payload?.versionId;
    if (typeof fileId !== 'string' || !fileId || typeof versionId !== 'string' || !versionId || input.kind !== 'approval') {
      throw new Error('A Files publish approval requires its file and version.');
    }
    return this.serialize(fileId, async() => {
      const receipt = await this.host.create({
        ...input,
        // Marks the record as written by this flow, so startup replay can tell it from older history.
        payload: { ...input.payload, publishApprovalStatus: 'pending' },
      }, timeoutMs, signal);
      const newer = { decisionId: receipt.record.id, versionId, versionLabel: this.labels.draftVersion(input.payload?.draftVersionLabel) };
      for (const older of await this.lookup.openPublishApprovalsForFile(fileId)) {
        if (older.id === receipt.record.id) continue;
        await this.supersede(older, newer);
      }
      return receipt;
    });
  }

  /** An authorized decision actor settles: approve, decline (with an optional note), or defer. */
  async resolve(record: DecisionRecord, response: DecisionResponse, actor: DecisionActor): Promise<SettleReceipt> {
    const fileId = record.payload?.fileId;
    if (typeof fileId !== 'string' || !fileId) return this.settle(record, response, actor);
    return this.serialize(fileId, async() => {
      const current = await this.lookup.findById(response.id);
      if (!current || current.conversationId !== response.conversationId) return { settled: false, reason: 'Request is no longer waiting.' };
      return this.settle(current, response, actor);
    });
  }

  /** Save the Files result of an approved decision. True when the stored outcome now matches. */
  async recordOutcome(id: string, report: PublishOutcomeReport): Promise<boolean> {
    const at = Date.now();
    const write: PublishOutcomeWrite = report.state === 'published'
      ? { state: 'published', publishOutcome: { state: 'published', at } }
      : { state: 'failed', error: report.error, publishOutcome: { state: 'failed', at, error: report.error, retryable: report.retryable } };
    const saved = await this.store.updatePublishOutcome(id, write);
    if (saved) {
      this.host.changed(saved);
      return true;
    }
    const latest = await this.lookup.findById(id);
    return latest?.status === 'approved' && latest.payload?.publishApprovalStatus === report.state;
  }

  /** An approved decision that a newer draft overtook before Files applied it; it must never publish. */
  async supersedeApproved(id: string, supersededBy: PublishApprovalSupersededBy): Promise<boolean> {
    const next = await this.store.supersedeApprovedPublish(id, {
      ...supersededBy, versionLabel: this.labels.draftVersion(supersededBy.versionLabel),
    }, Date.now());
    if (!next) return false;
    this.host.changed(next);
    return true;
  }

  async markOutcomeDelivered(id: string, state: string): Promise<boolean> {
    return this.store.markPublishOutcomeDelivered(id, state, Date.now());
  }

  async markRejectedInFiles(id: string): Promise<boolean> {
    return this.store.markPublishRejectedInFiles(id, Date.now());
  }

  async toApply(limit: number): Promise<DecisionRecord[]> {
    return this.lookup.publishApprovalsToApply(limit);
  }

  async newerThan(record: DecisionRecord): Promise<DecisionRecord | undefined> {
    const fileId = record.payload?.fileId;
    if (typeof fileId !== 'string' || !fileId) return undefined;
    return this.lookup.newerPublishApprovalForFile(fileId, record.createdAt, record.id);
  }

  private async supersede(older: DecisionRecord, newer: PublishApprovalSupersededBy): Promise<void> {
    const current = await this.lookup.findById(older.id);
    if (!current || !this.isPublishApproval(current)) return;
    // An approved draft whose publish failed is still pending in Files; a newer request must retire it.
    if (current.status === 'approved') {
      if (current.payload?.publishApprovalStatus === 'failed') await this.supersedeApproved(current.id, newer);
      return;
    }
    const now = Date.now();
    if (!['pending', 'deferred'].includes(current.status) || current.expiresAt <= now || current.payload?.versionId === newer.versionId) return;
    const next: DecisionRecord = {
      ...current,
      status: 'denied',
      attention: 'answered',
      settledAt: now,
      settledBy: 'system',
      payload: { ...current.payload, publishApprovalStatus: 'superseded', supersededBy: newer },
    };
    if (await this.store.settleDurablePublish(current.id, 'denied', next, now)) {
      this.host.changed(next);
      this.host.release(next);
    }
  }

  private async settle(record: DecisionRecord, response: DecisionResponse, actor: DecisionActor): Promise<SettleReceipt> {
    if (response.action === 'approved' && record.status === 'approved' || response.action === 'denied' && record.status === 'denied') {
      return { settled: true, conversationId: record.conversationId, reason: 'This decision was already settled.' };
    }
    if (record.payload?.publishApprovalStatus === 'superseded' && response.action === 'approved') {
      return { settled: false, reason: 'This draft was replaced by a newer draft. Request publication of the latest version.' };
    }
    if (!['approved', 'denied', 'deferred'].includes(response.action)) throw new Error('Choose approve, decline or defer');
    if (!['pending', 'deferred'].includes(record.status)) {
      return { settled: false, reason: record.status === 'expired'
        ? 'This request expired. Ask for a fresh request in the original conversation.'
        : 'This publish approval was already settled.' };
    }
    const now = Date.now();
    if (now >= record.expiresAt) {
      await this.host.reconcileExpired();
      return { settled: false, reason: 'This request expired. Ask for a fresh request in the original conversation.' };
    }
    if (response.action === 'deferred') return this.defer(record, response, now);
    const action = response.action as 'approved' | 'denied';
    const submittedNote = typeof response.note === 'string' ? response.note.slice(0, PublishApprovalSettlement.NOTE_MAX) : '';
    const note = submittedNote.trim() ? submittedNote : '';
    const { publishOutcome: _outcome, error: _error, ...payload } = record.payload ?? {};
    const next: DecisionRecord = {
      ...record,
      status: action,
      answeredBy: actor,
      attention: 'answered',
      settledAt: now,
      settledBy: actor.kind === 'human' ? 'human' : actor.agentId ?? 'agent',
      note: note || null,
      error: null,
      payload: {
        ...payload,
        // Approval starts a fresh Files attempt: no earlier outcome may stand in for its result.
        publishApprovalStatus: action === 'approved' ? 'pending' : 'declined',
        ...(note ? { note } : {}),
      },
    };
    if (!await this.store.settleDurablePublish(response.id, action, next, now)) {
      const existing = await this.lookup.findById(response.id);
      if (existing && (action === 'approved' && existing.status === 'approved' || action === 'denied' && existing.status === 'denied')) {
        return { settled: true, conversationId: existing.conversationId, reason: 'This decision was already settled.' };
      }
      if (existing?.payload?.publishApprovalStatus === 'superseded' && action === 'approved') {
        return { settled: false, reason: 'This draft was replaced by a newer draft. Request publication of the latest version.' };
      }
      return { settled: false, reason: 'Request is no longer pending.' };
    }
    this.host.changed(next);
    this.host.release(next);
    return { settled: true, conversationId: next.conversationId };
  }

  /** Deferred stays actionable: no settledAt, no answer, still approvable or declinable later. */
  private async defer(record: DecisionRecord, response: DecisionResponse, now: number): Promise<SettleReceipt> {
    if (record.status === 'deferred') return { settled: true, conversationId: record.conversationId };
    const next: DecisionRecord = { ...record, status: 'deferred' };
    if (!await this.store.settleDurablePublish(response.id, 'deferred', next, now)) {
      const existing = await this.lookup.findById(response.id);
      if (existing?.status === 'deferred') return { settled: true, conversationId: existing.conversationId };
      return { settled: false, reason: 'Request is no longer pending.' };
    }
    this.host.changed(next);
    return { settled: true, conversationId: next.conversationId };
  }

  private async serialize<T>(fileId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(fileId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve });
    const tail = previous.then(() => gate);
    this.queues.set(fileId, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.queues.get(fileId) === tail) this.queues.delete(fileId);
    }
  }
}

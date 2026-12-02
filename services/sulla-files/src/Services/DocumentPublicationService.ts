// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { LifecycleHttpError } from './LifecycleHttpError.js';
import { CODING_MANAGER_PROMPT_PATH } from '../Repositories/DocumentLifecycleRepository.js';

import type { FilesIdentity } from '../auth.js';
import type { TransactionRunner } from '../FilesTransaction.js';
import type { DocumentLifecycleRepository } from '../Repositories/DocumentLifecycleRepository.js';
import type pg from 'pg';

export interface PublishOptions {
  /** A version chosen by the route path; otherwise `bodyVersionId`, then the file's draft. */
  explicitVersionId?:string;
  bodyVersionId?:unknown;
  /** Compatibility publish: the caller's view of the draft must still be current. */
  requireExpectedDraft?:boolean;
  expectedDraftVersionId?:unknown;
  comment?:string | null;
  releaseCheckout?:boolean;
}

export interface ExpectedPublishReview {
  fileId: string;
  versionId: string;
  path: string;
  publishedVersionId: string | null;
  collectionId?: string;
  activeOccurrenceId?: string;
  requestId?: string;
  decisionId?: string;
  receiptCapability?: 'exact-v1';
}

export interface HistoricalPublishReceiptReview {
  fileId:string;
  versionId:string;
  path:string;
  publishedVersionId:string | null;
  collectionId:string;
  activeOccurrenceId:string;
  requestId:string;
  decisionId:string;
  receiptCapability:'exact-v1';
}

export type HistoricalPublishReceiptResolution =
  | { kind:'hit'; receipt:any }
  | { kind:'miss' };

export interface CheckinInput { versionId?:unknown; kind?:unknown; comment?:string | null }

/**
 * Draft → published transitions: publishing a version (superseding the prior published one,
 * numbering it as the next major), agent publish requests and their human approval, and check-in.
 */
export class DocumentPublicationService {
  constructor(
    private readonly lifecycle:DocumentLifecycleRepository,
    private readonly transactions:TransactionRunner,
  ) {}

  private async lockedFile(client:pg.PoolClient, id:string):Promise<any> {
    const row = await this.lifecycle.lockFile(client, id);
    if (!row) throw LifecycleHttpError.of(404, 'file not found');
    return row;
  }

  /** Publishes `versionId` of the locked file. Caller holds the transaction. */
  async publishLocked(client:pg.PoolClient, fileId:string, actor:FilesIdentity, versionId:string, comment:string | null, releaseCheckout = false):Promise<any> {
    LifecycleHttpError.requireHuman(actor);
    const file = await this.lockedFile(client, fileId);
    const active = await this.lifecycle.retentionActive(client, file.id);
    if (active) throw LifecycleHttpError.of(423, 'file is locked by record retention');
    if (!versionId) throw LifecycleHttpError.of(409, 'file has no draft to publish');
    const version = await this.lifecycle.lockVersion(client, versionId, file.id);
    if (!version) throw LifecycleHttpError.of(404, 'version not found');
    if (version.publication_status === 'published') return file;
    const major = await this.lifecycle.maxMajor(client, file.id) + 1;
    await this.lifecycle.supersedePublished(client, file.id);
    await this.lifecycle.markVersionPublished(client, version.id, major, actor.userId, comment);
    const result = await this.lifecycle.markFilePublished(client, file.id, version.id, releaseCheckout);
    await this.lifecycle.journalFile(client, result, 'put', version.id);
    return result;
  }

  /** Publishes in its own transaction (the caller already checked `manage` on the file). */
  publish(fileId:string, actor:FilesIdentity, options:PublishOptions):Promise<any> {
    return this.transactions.run('document-publish', async client => {
      const file = await this.lockedFile(client, fileId);
      const versionId = options.explicitVersionId ?? String(options.bodyVersionId ?? file.draft_version_id ?? '');
      if (options.requireExpectedDraft && options.expectedDraftVersionId !== file.draft_version_id) throw LifecycleHttpError.of(409, 'draft changed while publication was starting');
      return this.publishLocked(client, fileId, actor, versionId, options.comment ?? null, options.releaseCheckout ?? false);
    });
  }

  /** An agent asks a human to publish one of its draft versions (idempotent while pending). */
  async requestPublication(fileId:string, versionId:string, actor:FilesIdentity, reason:string | null, receiptRequested = false):Promise<any> {
    if (!LifecycleHttpError.isAgent(actor)) throw LifecycleHttpError.of(403, 'agent identity required');
    return this.transactions.run('document-publish-request', async client => {
      const file = await this.lockedFile(client, fileId);
      const version = await this.lifecycle.findDraftVersion(client, versionId, file.id);
      if (!version) throw LifecycleHttpError.of(404, 'version not found');
      const receiptCapable = receiptRequested && file.draft_version_id === version.id
        && await this.lifecycle.isCanonicalCodingManagerPrompt(client, file.id);
      if (receiptRequested && receiptCapable && file.deleted_at) throw LifecycleHttpError.of(409, 'canonical prompt draft is no longer live');
      return this.lifecycle.upsertPublishRequest(client, file, version.id, actor.jobId ?? actor.agentId ?? actor.userId, reason, receiptCapable);
    });
  }

  async listRequests(status:string, fileId:string | null):Promise<any[]> {
    if (!['pending','approved','rejected','expired'].includes(status)) throw LifecycleHttpError.of(400, 'invalid publish request status');
    return this.lifecycle.listPublishRequests(status, fileId);
  }

  /** Approves (publishes) or rejects a pending request. `onResolved` receives the request's file id. */
  decide(requestId:string, decision:'approve' | 'reject', actor:FilesIdentity, comment:string | null, onResolved:(fileId:string)=>void = () => {},
    review?:{ expected: ExpectedPublishReview; receiptCapable?:boolean; authorize?: (client:pg.PoolClient, fileId:string)=>Promise<unknown> }):Promise<{ file:any; request:any; receipt?:any; replay?:boolean }> {
    return this.transactions.run('document-publish-decision', async client => {
      const publication = await this.lifecycle.lockPublishRequest(client, requestId);
      if (!publication) throw LifecycleHttpError.of(404, 'publish request not found');
      onResolved(publication.file_id);
      const expected = review?.expected;
      let file:any = await this.lockedFile(client, publication.file_id);
      if (review?.authorize) await review.authorize(client, publication.file_id);

      // A retried approval must reconcile the committed receipt before looking
      // at the pending request or current draft. It never publishes twice.
      const receiptCapable = decision === 'approve' && review?.receiptCapable === true
        && expected?.receiptCapability === 'exact-v1';
      if (receiptCapable) {
        this.requireReceiptReview(publication, expected, requestId);
        const snapshot = await this.lifecycle.publishDecisionSnapshot(client, requestId, expected.decisionId!);
        const receipt = this.receiptFrom(snapshot);
        if (this.exactReceipt(snapshot, expected)) {
          if (file.collection_id !== expected.collectionId || file.path !== CODING_MANAGER_PROMPT_PATH || file.deleted_at
            || !await this.lifecycle.isCanonicalCodingManagerPrompt(client, file.id)) {
            throw LifecycleHttpError.of(409, 'canonical prompt scope changed');
          }
          return { file, request: publication, receipt, replay: true };
        }
      }
      if (publication.status !== 'pending') throw LifecycleHttpError.of(409, `publish request is ${publication.status}`);

      if (expected && (publication.file_id !== expected.fileId || publication.version_id !== expected.versionId
        || file.deleted_at || file.path !== expected.path || file.draft_version_id !== expected.versionId
        || file.published_version_id !== expected.publishedVersionId
        || (receiptCapable && file.collection_id !== expected.collectionId))) throw LifecycleHttpError.of(409, 'reviewed draft changed');
      if (receiptCapable) {
        this.requireReceiptReview(publication, expected, requestId);
        if (!await this.lifecycle.isCanonicalCodingManagerPrompt(client, file.id)
          || publication.receipt_capability !== 'exact-v1'
          || publication.reviewed_collection_id !== file.collection_id
          || publication.reviewed_path !== file.path
          || publication.reviewed_published_version_id !== file.published_version_id
          || publication.reviewed_occurrence_id !== file.publication_occurrence_id) {
          throw LifecycleHttpError.of(409, 'reviewed publication occurrence changed');
        }
      }
      if (decision === 'approve') file = await this.publishLocked(client, publication.file_id, actor, publication.version_id, comment);
      const decided = await this.lifecycle.decidePublishRequest(client, publication.id, decision === 'approve' ? 'approved' : 'rejected', actor.userId);
      const receipt = receiptCapable
        ? await this.lifecycle.insertPublishDecisionReceipt(client, {
          decisionId: expected!.decisionId!, requestId: publication.id, collectionId: file.collection_id,
          fileId: file.id, path: file.path, versionId: publication.version_id,
          reviewedPublishedVersionId: publication.reviewed_published_version_id,
          reviewedOccurrenceId: publication.reviewed_occurrence_id,
          activeOccurrenceId: file.publication_occurrence_id,
        })
        : undefined;
      return { file, request: decided, ...(receipt ? { receipt } : {}) };
    });
  }

  /** In-transaction, Manage-checked decision replay and current pointer snapshot. */
  readDecisionSnapshot(requestId:string, decisionId:string, authorize:(client:pg.PoolClient, fileId:string)=>Promise<unknown>):Promise<any> {
    return this.transactions.run('document-publish-receipt-read', async client => {
      const publication = await this.lifecycle.findPublishRequest(client, requestId);
      if (!publication) throw LifecycleHttpError.of(404, 'publish request not found');
      await authorize(client, publication.file_id);
      return this.lifecycle.publishDecisionSnapshot(client, requestId, decisionId);
    });
  }

  /** Reads pointer, occurrence and the matching active receipt from one SELECT snapshot. */
  readActivePublication(fileId:string, authorize:(client:pg.PoolClient, fileId:string)=>Promise<unknown>):Promise<any> {
    return this.transactions.run('document-active-publication-read', async client => {
      const snapshot = await this.lifecycle.activePublicationSnapshot(client, fileId);
      if (!snapshot || snapshot.deleted_at) throw LifecycleHttpError.of(404, 'published file not found');
      await authorize(client, fileId);
      return snapshot;
    });
  }

  /** Files-owned canonical lookup; scope, active pointer, occurrence and receipt share one DB snapshot. */
  readCanonicalCodingManagerPrompt(authorize:(client:pg.PoolClient, fileId:string)=>Promise<unknown>):Promise<any | null> {
    return this.transactions.run('document-canonical-prompt-read', async client => {
      const snapshot = await this.lifecycle.canonicalCodingManagerPromptSnapshot(client);
      if (!snapshot) return null;
      await authorize(client, snapshot.file_id);
      return this.isActiveCanonicalReceipt(snapshot) ? snapshot : null;
    });
  }

  /** Reads one authorized historical receipt (or eligible pending miss) without touching publication state. */
  readCanonicalPublishDecisionReceipt(expected:HistoricalPublishReceiptReview,
    authorize:(client:pg.PoolClient, fileId:string)=>Promise<unknown>):Promise<HistoricalPublishReceiptResolution> {
    return this.transactions.run('document-canonical-prompt-receipt-read', async client => {
      const snapshot = await this.lifecycle.canonicalPublishDecisionReceiptSnapshot(client, expected.requestId, expected.decisionId);
      if (!snapshot) throw LifecycleHttpError.of(404, 'canonical prompt not found');
      // Current human authorization and canonical scope are observed on this transaction's same MVCC snapshot.
      await authorize(client, snapshot.canonical_file_id);
      if (!this.matchesHistoricalReview(snapshot, expected)) throw LifecycleHttpError.of(409, 'publication receipt review does not match');
      if (snapshot.request_status === 'approved') {
        if (!snapshot.request_has_receipt || !this.exactReceipt(snapshot, expected)) {
          throw LifecycleHttpError.of(409, 'approved request has no exact publication receipt');
        }
        const receipt = this.receiptFrom(snapshot);
        if (!receipt) throw LifecycleHttpError.of(409, 'publication receipt is unavailable');
        return { kind:'hit', receipt };
      }
      if (snapshot.request_status === 'pending' && !snapshot.request_has_receipt && !snapshot.receipt_decision_id) return { kind:'miss' };
      throw LifecycleHttpError.of(409, 'publication request is not eligible for receipt replay');
    }, { readOnlyRepeatableRead:true });
  }

  private requireReceiptReview(publication:any, expected:ExpectedPublishReview | undefined, requestId:string): asserts expected is ExpectedPublishReview & {
    collectionId:string; activeOccurrenceId:string; requestId:string; decisionId:string; receiptCapability:'exact-v1';
  } {
    if (!expected || expected.receiptCapability !== 'exact-v1' || typeof expected.collectionId !== 'string' || typeof expected.activeOccurrenceId !== 'string'
      || typeof expected.requestId !== 'string' || typeof expected.decisionId !== 'string'
      || !expected.decisionId.trim() || expected.requestId !== requestId || typeof expected.fileId !== 'string'
      || typeof expected.versionId !== 'string' || typeof expected.path !== 'string'
      || publication.id !== requestId || publication.file_id !== expected.fileId || publication.version_id !== expected.versionId
      || publication.reviewed_collection_id !== expected.collectionId || publication.reviewed_path !== expected.path
      || publication.reviewed_published_version_id !== expected.publishedVersionId
      || publication.reviewed_occurrence_id !== expected.activeOccurrenceId
      || publication.receipt_capability !== 'exact-v1') {
      throw LifecycleHttpError.of(409, 'reviewed publication receipt does not match the Files request');
    }
  }

  private exactReceipt(snapshot:any, expected:ExpectedPublishReview):boolean {
    return Boolean(snapshot?.receipt_decision_id === expected.decisionId && snapshot.receipt_request_id === expected.requestId
      && snapshot.receipt_collection_id === expected.collectionId && snapshot.receipt_file_id === expected.fileId
      && snapshot.receipt_path === expected.path && snapshot.receipt_version_id === expected.versionId
      && snapshot.receipt_reviewed_published_version_id === expected.publishedVersionId
      && snapshot.receipt_reviewed_occurrence_id === expected.activeOccurrenceId
      && snapshot.request_file_id === expected.fileId && snapshot.request_version_id === expected.versionId
      && snapshot.request_status === 'approved' && snapshot.receipt_request_status === 'approved'
      && typeof snapshot.receipt_active_occurrence_id === 'string' && snapshot.receipt_active_occurrence_id.length > 0);
  }

  private matchesHistoricalReview(snapshot:any, expected:HistoricalPublishReceiptReview):boolean {
    return expected.receiptCapability === 'exact-v1'
      && expected.path === CODING_MANAGER_PROMPT_PATH
      && Object.hasOwn(expected, 'publishedVersionId')
      && (expected.publishedVersionId === null || typeof expected.publishedVersionId === 'string')
      && snapshot.canonical_file_id === expected.fileId
      && snapshot.canonical_collection_id === expected.collectionId
      && snapshot.canonical_path === CODING_MANAGER_PROMPT_PATH
      && snapshot.canonical_deleted_at === null
      && snapshot.canonical_system_area === 'sulla'
      && snapshot.canonical_collection_published === true
      && snapshot.canonical_collection_legacy_source === false
      && snapshot.request_id === expected.requestId
      && snapshot.request_file_id === expected.fileId
      && snapshot.request_version_id === expected.versionId
      && snapshot.request_reviewed_collection_id === expected.collectionId
      && snapshot.request_reviewed_path === expected.path
      && snapshot.request_reviewed_published_version_id === expected.publishedVersionId
      && snapshot.request_reviewed_occurrence_id === expected.activeOccurrenceId
      && snapshot.request_receipt_capability === 'exact-v1';
  }

  private isActiveCanonicalReceipt(snapshot:any):boolean {
    return Boolean(snapshot?.published_version_id && snapshot.receipt_decision_id
      && snapshot.path === CODING_MANAGER_PROMPT_PATH && snapshot.collection_system_area === 'sulla'
      && snapshot.collection_published === true && snapshot.collection_legacy_source === false
      && snapshot.collection_id === snapshot.receipt_collection_id
      && snapshot.file_id === snapshot.receipt_file_id
      && snapshot.path === snapshot.receipt_path
      && snapshot.published_version_id === snapshot.receipt_version_id
      && snapshot.published_version_id === snapshot.receipt_request_version_id
      && snapshot.receipt_request_id && snapshot.receipt_request_status === 'approved'
      && snapshot.receipt_capability === 'exact-v1'
      && snapshot.active_occurrence_id === snapshot.receipt_active_occurrence_id
      && typeof snapshot.active_occurrence_id === 'string' && snapshot.active_occurrence_id.length > 0
      && snapshot.receipt_reviewed_occurrence_id
      && snapshot.receipt_reviewed_published_version_id === snapshot.reviewed_published_version_id
      && snapshot.receipt_reviewed_occurrence_id === snapshot.reviewed_occurrence_id);
  }

  private receiptFrom(snapshot:any):any | undefined {
    if (!snapshot?.receipt_decision_id) return undefined;
    return {
      decisionId: snapshot.receipt_decision_id, requestId: snapshot.receipt_request_id,
      collectionId: snapshot.receipt_collection_id, fileId: snapshot.receipt_file_id,
      path: snapshot.receipt_path, versionId: snapshot.receipt_version_id,
      reviewedPublishedVersionId: snapshot.receipt_reviewed_published_version_id,
      reviewedOccurrenceId: snapshot.receipt_reviewed_occurrence_id,
      activeOccurrenceId: snapshot.receipt_active_occurrence_id, committedAt: snapshot.receipt_committed_at,
    };
  }

  /** Checks a draft in (numbers it major or minor) and releases the editor's checkout. */
  checkin(fileId:string, actor:FilesIdentity, input:CheckinInput):Promise<any> {
    return this.transactions.run('document-checkin', async client => {
      const file = await this.lockedFile(client, fileId); if (file.record_lock_type !== 'none') throw LifecycleHttpError.of(423, 'record is locked');
      const actorDevice = actor.deviceId || 'server-web';
      if (file.require_checkout && (file.checked_out_by_user_id !== actor.userId || file.checked_out_by_device_id !== actorDevice)) throw LifecycleHttpError.of(409, 'file must be checked out by this editor');
      if (file.checked_out_by_user_id && file.checked_out_by_user_id !== actor.userId) throw LifecycleHttpError.of(409, 'file is checked out by another editor');
      const versionId = String(input.versionId ?? file.draft_version_id ?? ''); const kind = input.kind === 'major' ? 'major' : 'minor';
      const major = kind === 'major' ? await this.lifecycle.maxMajor(client, file.id) + 1 : await this.lifecycle.maxMajor(client, file.id);
      const minor = kind === 'major' ? 0 : await this.lifecycle.maxMinor(client, file.id, major) + 1;
      if (!await this.lifecycle.checkinVersion(client, versionId, file.id, input.comment ?? null, kind, major, minor)) throw LifecycleHttpError.of(404, 'version not found');
      const updated = await this.lifecycle.releaseCheckout(client, file.id);
      await this.lifecycle.journalFile(client, updated); return updated;
    });
  }
}

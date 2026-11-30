// SPDX-License-Identifier: GPL-2.0-or-later

import type { DecisionRecord } from './decisions';

export type PublishApprovalStatus = 'pending' | 'publishing' | 'published' | 'declined' | 'superseded' | 'expired' | 'failed';
export type UseCaseKind = 'agent' | 'skill' | 'workflow' | 'function' | 'recipe';

export interface PublishApprovalView {
  decisionId: string;
  requestId: string;
  fileId: string;
  versionId: string;
  path: string;
  itemName: string;
  itemKind: UseCaseKind | null;
  draftVersionLabel: string;
  publishedVersionId: string | null;
  publishedVersionLabel: string | null;
  requestedBy: { id: string; label: string } | null;
  reason: string | null;
  askedAt: number;
  expiresAt: number | null;
  status: PublishApprovalStatus;
  settledAt: number | null;
  settledBy: string | null;
  note: string | null;
  supersededBy: { decisionId: string; versionId: string; versionLabel: string } | null;
  error: string | null;
}

type CompatibleDecisionRecord = Omit<DecisionRecord, 'payload' | 'status'> & {
  payload?: Record<string, unknown>;
  status: DecisionRecord['status'] | PublishApprovalStatus | 'resolved';
  settledAt?: number;
  settledBy?: string;
  note?: string;
  error?: string;
  outcome?: { decision?: string };
  requestedBy?: { id?: string; agentId?: string; label?: string; jobId?: string; taskIndex?: number };
  answeredBy?: DecisionRecord['answeredBy'] & { label?: string };
};

export class PublishApprovalViewBuilder {
  static isPublishApproval(record: DecisionRecord): boolean {
    const payload = (record as CompatibleDecisionRecord).payload;
    return record.kind === 'approval'
      && typeof payload?.filesPublishRequestId === 'string'
      && payload.filesPublishRequestId.length > 0;
  }

  static fromRecord(record: DecisionRecord): PublishApprovalView {
    const compatible = record as CompatibleDecisionRecord;
    const payload = compatible.payload ?? {};
    const requesterId = compatible.requestedBy?.id ?? compatible.requestedBy?.agentId
      ?? (compatible.requestedBy?.jobId ? `job:${ compatible.requestedBy.jobId }` : undefined);
    const requestedBy = requesterId
      ? { id: requesterId, label: compatible.requestedBy?.label ?? requesterId }
      : null;
    const itemKind = payload.itemKind;
    const allowedKinds: UseCaseKind[] = ['agent', 'skill', 'workflow', 'function', 'recipe'];
    const supersededBy = payload.supersededBy;
    const settledBy = compatible.settledBy ?? compatible.answeredBy?.label
      ?? (compatible.answeredBy?.kind === 'agent' ? compatible.answeredBy.agentId : undefined)
      ?? (compatible.answeredBy?.kind === 'human' ? 'human' : null);

    return {
      decisionId: record.id,
      requestId: this.stringOr(payload.filesPublishRequestId, ''),
      fileId: this.stringOr(payload.fileId, ''),
      versionId: this.stringOr(payload.versionId, ''),
      path: this.stringOr(payload.path, ''),
      itemName: this.stringOr(payload.itemName, ''),
      itemKind: typeof itemKind === 'string' && allowedKinds.includes(itemKind as UseCaseKind)
        ? itemKind as UseCaseKind
        : null,
      draftVersionLabel: this.stringOr(payload.draftVersionLabel, 'draft'),
      publishedVersionId: this.stringOr(payload.publishedVersionId, null),
      publishedVersionLabel: this.stringOr(payload.publishedVersionLabel, null),
      requestedBy,
      reason: this.stringOr(payload.reason, null),
      askedAt: record.createdAt,
      expiresAt: typeof record.expiresAt === 'number' ? record.expiresAt : null,
      status: this.statusFor(compatible),
      settledAt: typeof compatible.settledAt === 'number' ? compatible.settledAt : null,
      settledBy: typeof settledBy === 'string' ? settledBy : null,
      note: this.stringOr(compatible.note ?? payload.note, null),
      supersededBy: supersededBy && typeof supersededBy === 'object'
        && typeof (supersededBy as Record<string, unknown>).decisionId === 'string'
        && typeof (supersededBy as Record<string, unknown>).versionId === 'string'
        && typeof (supersededBy as Record<string, unknown>).versionLabel === 'string'
        ? {
            decisionId: (supersededBy as { decisionId: string }).decisionId,
            versionId: (supersededBy as { versionId: string }).versionId,
            versionLabel: (supersededBy as { versionLabel: string }).versionLabel,
          }
        : null,
      error: this.stringOr(compatible.error ?? payload.error ?? this.publishOutcomeError(payload.publishOutcome), null),
    };
  }

  private static statusFor(record: CompatibleDecisionRecord): PublishApprovalStatus {
    const payloadStatus = record.payload?.publishApprovalStatus;
    const outcome = record.payload?.publishOutcome;
    const outcomeState = outcome && typeof outcome === 'object'
      ? (outcome as Record<string, unknown>).state
      : undefined;
    const approvalResolved = record.status === 'approved'
      || record.status === 'resolved' && record.outcome?.decision === 'approve';
    if (approvalResolved) {
      if (outcomeState === 'failed' || payloadStatus === 'failed') return 'failed';
      if (outcomeState === 'published' || payloadStatus === 'published') return 'published';
      return 'publishing';
    }
    if (record.payload?.supersededBy && typeof record.payload.supersededBy === 'object') return 'superseded';
    if (payloadStatus === 'superseded') return 'superseded';
    if (payloadStatus === 'declined') return 'declined';
    if (payloadStatus === 'expired') return 'expired';
    if (record.status === 'pending' || record.status === 'deferred') return 'pending';
    if (record.status === 'denied' || record.status === 'resolved' && record.outcome?.decision === 'deny') return 'declined';
    if (record.status === 'expired') return 'expired';
    return 'failed';
  }

  private static publishOutcomeError(value: unknown): string | null {
    if (!value || typeof value !== 'object') return null;
    const error = (value as Record<string, unknown>).error;
    return typeof error === 'string' && error.length > 0 ? error : null;
  }

  private static stringOr(value: unknown, fallback: string): string;
  private static stringOr(value: unknown, fallback: null): string | null;
  private static stringOr(value: unknown, fallback: string | null): string | null {
    return typeof value === 'string' && value.length > 0 ? value : fallback;
  }
}

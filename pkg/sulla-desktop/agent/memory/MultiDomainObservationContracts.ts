// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** The only domains emitted by the durable multi-domain observation writer. */
export type MultiDomainObservationDomain =
  | 'agent'
  | 'business'
  | 'environment'
  | 'human'
  | 'observation'
  | 'projects'
  | 'skills'
  | 'world';

/** Opaque lookup only. Read scope identity is derived from the current durable grant, not caller fields. */
export interface MultiDomainObservationScopeKey {
  readonly authorityRef: string;
}

export interface MultiDomainObservationRow {
  readonly id: string;
  readonly revision: string;
  readonly domain: MultiDomainObservationDomain;
  readonly statement: string;
  readonly priority: boolean;
  /** Canonical UTC ISO-8601 timestamp. */
  readonly occurredAt: string;
  readonly source: { readonly kind: string; readonly id: string };
}

export type MultiDomainObservationChange =
  | { readonly cursor: string; readonly kind: 'upsert'; readonly row: MultiDomainObservationRow }
  | { readonly cursor: string; readonly kind: 'remove'; readonly id: string; readonly revision: string };

export interface MultiDomainObservationSnapshot {
  readonly epoch: string;
  readonly watermark: string;
  readonly rows: readonly MultiDomainObservationRow[];
}

export interface MultiDomainObservationChangesRequest {
  readonly epoch: string;
  readonly after: string;
}

export type MultiDomainObservationChanges =
  | {
    readonly epoch: string;
    readonly resetRequired: false;
    readonly from: string;
    readonly to: string;
    readonly changes: readonly MultiDomainObservationChange[];
  }
  | {
    readonly epoch: string;
    readonly resetRequired: true;
    readonly from: string;
    readonly to: string;
    readonly changes: readonly [];
  };

export interface MultiDomainObservationCurrentRequest {
  readonly epoch: string;
  readonly revisions: readonly { readonly id: string; readonly revision: string }[];
}

export interface MultiDomainObservationCurrentResult {
  readonly epoch: string;
  /** True means the caller must discard cached rows and rebuild; visible is empty on reset or authority failure. */
  readonly resetRequired: boolean;
  /** Only revisions which are still the authoritative head in this trusted scope. */
  readonly visible: readonly { readonly id: string; readonly revision: string }[];
}

/** Incremental consumption may skip global cursors owned by other scopes; compare tokens only, never +1/lexically. */
export interface MultiDomainObservationReadPort {
  snapshot(scope: MultiDomainObservationScopeKey, signal?: AbortSignal): Promise<MultiDomainObservationSnapshot>;
  changes(scope: MultiDomainObservationScopeKey, request: MultiDomainObservationChangesRequest, signal?: AbortSignal): Promise<MultiDomainObservationChanges>;
  current(scope: MultiDomainObservationScopeKey, request: MultiDomainObservationCurrentRequest, signal?: AbortSignal): Promise<MultiDomainObservationCurrentResult>;
}

export interface MultiDomainObservationTrustedActor {
  readonly id: string;
  readonly label: string;
}

export interface MultiDomainObservationScopeGrant {
  readonly subjectId: string;
  readonly agentId: string;
  readonly workspaceId?: string;
  readonly authEpoch: string;
  /** Opaque, non-reusable durable grant identifier from trusted auth context. */
  readonly authorityRef: string;
  /** Database-issued fencing generation captured with the committed source. */
  readonly grantFence: string;
}

/** Input to the trusted adapter's durable grant registration; never populated from a user query. */
export interface MultiDomainObservationScopeGrantInput {
  readonly subjectId: string;
  readonly agentId: string;
  readonly workspaceId?: string;
  readonly authEpoch: string;
  readonly authorityRef: string;
}

export interface MultiDomainObservationScopeGrantRevocation {
  readonly authorityRef: string;
  readonly revocationId: string;
  readonly actorId: string;
  readonly reason: string;
  readonly occurredAt: string;
}

/** Implemented by inert storage and called only by a trusted current-authority adapter. */
export interface MultiDomainObservationScopeGrantPort {
  establishCurrentGrant(input: MultiDomainObservationScopeGrantInput): Promise<MultiDomainObservationScopeGrant>;
  revokeCurrentGrant(revocation: MultiDomainObservationScopeGrantRevocation): Promise<{ duplicate: boolean; grantFence: string }>;
}

export interface MultiDomainObservationEvidence {
  readonly id: string;
  readonly sourceId: string;
  /** Exact durable source locator (message ID + segment/offset or equivalent), not copied source text. */
  readonly reference: string;
  readonly sha256: string;
  readonly originRole: 'user';
  readonly verified: true;
  /** Loaded transiently for extraction; never persisted in the writer tables. */
  readonly content: string;
}

/** Returned only by a durable source adapter after the successful user turn commit is proven. */
export interface MultiDomainObservationCommittedSource {
  readonly sourceId: string;
  readonly sourceKind: 'conversation_user_turn';
  readonly threadId: string;
  readonly turnId: string;
  readonly actor: MultiDomainObservationTrustedActor;
  readonly scopes: readonly MultiDomainObservationScopeGrant[];
  readonly evidence: readonly MultiDomainObservationEvidence[];
  readonly committedAt: string;
  readonly eligibility: {
    readonly committed: true;
    readonly successful: true;
    readonly finalUserTurn: true;
    readonly analyzableUserInput: true;
    readonly includeObservations: true;
    readonly workflowExcluded: true;
    readonly supportSessionExcluded: true;
    readonly intermediateTurn: false;
    readonly toolOnly: false;
    readonly retryOnly: false;
    readonly aborted: false;
    readonly compactionOnly: false;
  };
}

/** Reader is a strict durable proof lookup; no message-count fallback or reconstructed identity is permitted. */
export interface MultiDomainObservationCommittedSourcePort {
  resolveCommittedSuccessfulSource(sourceId: string, signal?: AbortSignal): Promise<MultiDomainObservationCommittedSource | null>;
  resolveCommittedRevocation(sourceId: string, signal?: AbortSignal): Promise<MultiDomainObservationSourceRevocation | null>;
}

export interface MultiDomainObservationSourceRevocation {
  readonly sourceId: string;
  readonly revocationId: string;
  readonly actorId: string;
  readonly reason: string;
  readonly occurredAt: string;
}

interface MultiDomainObservationProposalBase {
  readonly domain: MultiDomainObservationDomain;
  readonly scope: MultiDomainObservationScopeGrant;
  readonly claimSubject: string;
  readonly claimPredicate: string;
  readonly priority: boolean;
  readonly context: string;
  readonly provenance: string;
  readonly evidenceIds: readonly string[];
}

/** Support adds independent evidence; correction/retirement must name the exact current revision. */
export type MultiDomainObservationProposal =
  | (MultiDomainObservationProposalBase & {
    readonly disposition: 'support';
    readonly operation: 'upsert';
    readonly statement: string;
    readonly targetRevisionId?: never;
  })
  | (MultiDomainObservationProposalBase & {
    readonly disposition: 'correction';
    readonly operation: 'upsert';
    readonly statement: string;
    readonly targetRevisionId: string;
  })
  | (MultiDomainObservationProposalBase & {
    readonly disposition: 'retirement';
    readonly operation: 'remove';
    readonly statement: null;
    readonly targetRevisionId: string;
  });

export interface MultiDomainObservationExtractor {
  readonly version: string;
  extract(
    source: MultiDomainObservationCommittedSource,
    signal?: AbortSignal,
  ): Promise<readonly MultiDomainObservationProposal[]>;
}

export type MultiDomainObservationJobStatus = 'queued' | 'leased' | 'retry' | 'completed' | 'no-op' | 'quarantined';

export interface MultiDomainObservationEnqueueResult {
  readonly jobId: string;
  readonly sourceId: string;
  readonly ingestKey: string;
  readonly status: MultiDomainObservationJobStatus;
  readonly duplicate: boolean;
}

export interface MultiDomainObservationProcessResult {
  readonly status: 'idle' | 'completed' | 'no-op' | 'retry' | 'quarantined' | 'lease-lost';
  readonly jobId?: string;
  readonly applied?: number;
  readonly ignored?: number;
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Caller-controlled search input. Conversation IDs are deliberately absent. */
export interface ConversationExcerptRequest {
  readonly query: string;
  readonly window: {
    readonly fromEpochMs: number;
    readonly toEpochMs: number;
  };
}

declare const trustedScopeBrand: unique symbol;

/** Opaque scope resolved from trusted invocation state, never from the request. */
export interface TrustedConversationScope {
  readonly [trustedScopeBrand]: true;
}

export interface TrustedConversationScopeProvider {
  resolveForCurrentInvocation(signal: AbortSignal): Promise<TrustedConversationScope | null>;
}

/** Opaque authorization-time revision for an explicitly eligible conversation. */
export interface EligibleConversationReference {
  readonly conversationId: string;
  readonly revisionToken: string;
}

export type ConversationVisibility = 'visible' | 'hidden' | 'deleted' | 'archived' | 'missing' | 'ineligible';

export interface CurrentConversationVisibility {
  readonly conversationId: string;
  readonly visibility: ConversationVisibility;
  readonly eligible: boolean;
  readonly revisionToken: string;
}

export interface ConversationMessageRevisionReference {
  readonly conversationId: string;
  readonly messageId: string;
  readonly revisionToken: string;
}

/**
 * Trusted authorization port. Implementations must enumerate IDs from the
 * current trusted scope, enforce the supplied cap, and validate visibility and
 * revisions from an authoritative source. There is intentionally no Desktop
 * database adapter until those semantics have a canonical backing.
 */
export interface TrustedConversationAuthorizationRepository {
  listEligibleConversationIds(input: {
    readonly scope: TrustedConversationScope;
    readonly window: ConversationExcerptRequest['window'];
    readonly limit: number;
    readonly signal: AbortSignal;
  }): Promise<readonly EligibleConversationReference[]>;

  readCurrentVisibilityAndRevision(input: {
    readonly scope: TrustedConversationScope;
    readonly eligibleConversations: readonly EligibleConversationReference[];
    readonly signal: AbortSignal;
  }): Promise<readonly CurrentConversationVisibility[]>;

  /** Revalidate scope access, visibility, and both revision sets immediately before returning excerpts. */
  revalidateForSend(input: {
    readonly scope: TrustedConversationScope;
    readonly eligibleConversations: readonly EligibleConversationReference[];
    readonly messageRevisions: readonly ConversationMessageRevisionReference[];
    readonly signal: AbortSignal;
  }): Promise<boolean>;
}

export type ConversationMessageRole = 'user' | 'assistant' | 'system' | 'tool' | 'unknown';

/** Source rows are untrusted transcript data, not factual claims. */
export interface ConversationExcerptCandidate {
  readonly conversationId: string;
  readonly messageId: string;
  readonly seq: string;
  readonly role: ConversationMessageRole;
  readonly content: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revisionToken: string;
}

/**
 * Read-only transcript seam. Implementations may read only the provided IDs,
 * must parameterize query/ID values, and must honor all supplied bounds.
 */
export interface ConversationExcerptSource {
  findUserExcerpts(input: {
    readonly eligibleConversationIds: readonly string[];
    readonly query: string;
    readonly window: ConversationExcerptRequest['window'];
    readonly limit: number;
    readonly maxContentBytes: number;
    readonly signal: AbortSignal;
  }): Promise<readonly ConversationExcerptCandidate[]>;
}

export interface ConversationExcerptEvidence {
  readonly conversationId: string;
  readonly messageId: string;
  /** PostgreSQL BIGINT sequence represented as decimal text. */
  readonly seq: string;
  readonly role: 'user';
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly conversationRevision: string;
  readonly messageRevision: string;
  /** HTML-escaped transcript content; never a derived fact. */
  readonly escapedContent: string;
  readonly contentTrust: 'untrusted-user-context';
  readonly truncated: boolean;
}

export type ConversationExcerptFailureReason =
  | 'invalid_request'
  | 'unavailable'
  | 'authorization_changed'
  | 'invalid_source_response';

export type ConversationExcerptResult =
  | {
    readonly status: 'ready';
    readonly evidence: readonly ConversationExcerptEvidence[];
    /** This repository does not infer or assert facts from transcript text. */
    readonly facts: readonly [];
  }
  | {
    readonly status: 'unavailable';
    readonly reason: ConversationExcerptFailureReason;
    readonly evidence: readonly [];
    readonly facts: readonly [];
  };

export interface ConversationExcerptClock {
  nowEpochMilliseconds(): number;
}

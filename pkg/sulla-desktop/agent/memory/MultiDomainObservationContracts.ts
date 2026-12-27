// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** The eight memory domains, each owned by one singleton writer. */
export type MultiDomainObservationDomain =
  | 'agent'
  | 'business'
  | 'environment'
  | 'human'
  | 'observation'
  | 'projects'
  | 'skills'
  | 'world';

/** Memory is installation-wide today; optional provenance columns say where a transcript-backed sentence came from. */
export type MultiDomainObservationScope = 'global';

/** A fact was stated or shown in the material; an inference was concluded from it. */
export type MultiDomainObservationLevel = 'fact' | 'inference';

export type MultiDomainObservationStatus = 'active' | 'archived';

/** Where a sentence came from: one conversation and the conversation_messages.seq range reviewed. */
export interface MultiDomainObservationProvenance {
  readonly sourceThreadId: string;
  readonly sourceConversationId: string;
  readonly sourceAgentId?: string;
  readonly sourceChannelId?: string;
  readonly fromSeq: string;
  readonly toSeq: string;
  /** Short quote or paraphrase of the material that supports the sentence. */
  readonly evidence: string;
}

/** Origin summary for a stored revision: transcript conversation or manual/agent-added without provenance. */
export type MultiDomainObservationRecordSource =
  | { readonly kind: 'conversation'; readonly conversationId: string }
  | { readonly kind: 'manual' };

/** Per-call write context passed from tool/service boundaries. */
export interface MultiDomainObservationWriteOptions {
  /** Verified execution thread id; domain-writer threads must attach full provenance. */
  readonly executionThreadId?: string | null;
  /** Explicitly require full transcript provenance regardless of caller thread. */
  readonly requireProvenance?: boolean;
}

export interface MultiDomainObservationAddInput {
  readonly domain: MultiDomainObservationDomain;
  readonly content: string;
  readonly level: MultiDomainObservationLevel;
  readonly basis?: string;
  readonly provenance: MultiDomainObservationProvenance | null;
  readonly writtenBy: string;
}

export interface MultiDomainObservationMergeEvidenceInput extends MultiDomainObservationProvenance {
  readonly observationId: string;
  readonly level: MultiDomainObservationLevel;
  readonly basis?: string;
  readonly writtenBy: string;
}

export interface MultiDomainObservationSupersedeInput {
  readonly observationId: string;
  /** Compare-and-set: the revision the caller read as current. */
  readonly expectedRevisionId: string;
  readonly content: string;
  readonly level: MultiDomainObservationLevel;
  readonly basis?: string;
  readonly reason: string;
  readonly provenance: MultiDomainObservationProvenance | null;
  readonly writtenBy: string;
}

export interface MultiDomainObservationArchiveInput {
  readonly observationId: string;
  readonly reason: string;
  readonly writtenBy: string;
}

export interface MultiDomainObservationSearchInput {
  readonly domains: readonly MultiDomainObservationDomain[];
  readonly query: string;
  readonly limit: number;
  readonly includeArchived: boolean;
  readonly includeHistory: boolean;
}

export interface MultiDomainObservationListInput {
  readonly domains: readonly MultiDomainObservationDomain[];
  readonly limit: number;
  readonly offset: number;
  readonly level?: MultiDomainObservationLevel;
  readonly sourceConversationId?: string;
  readonly includeArchived: boolean;
  /** Leave out installer-authored rows (core memory seed and memory packs); recall reads those separately. */
  readonly excludeInstallerRows?: boolean;
}

export interface MultiDomainObservationInstallerListInput {
  readonly domains: readonly MultiDomainObservationDomain[];
  readonly limit: number;
}

export interface MultiDomainObservationRecord {
  readonly observationId: string;
  readonly revisionId: string;
  readonly revisionNumber: number;
  readonly isCurrent: boolean;
  readonly domain: MultiDomainObservationDomain;
  readonly scope: MultiDomainObservationScope;
  readonly status: MultiDomainObservationStatus;
  readonly content: string;
  readonly level: MultiDomainObservationLevel;
  readonly basis: string | null;
  readonly provenance: MultiDomainObservationProvenance | null;
  readonly source?: MultiDomainObservationRecordSource;
  readonly evidenceCount: number;
  readonly supersedesRevisionId: string | null;
  readonly writtenBy: string;
  readonly createdAt: string;
}

export interface MultiDomainObservationWriteResult {
  readonly outcome: 'created' | 'duplicate' | 'archived_duplicate' | 'superseded' | 'merged' | 'archived' | 'already-archived';
  readonly record: MultiDomainObservationRecord;
}

export interface MultiDomainObservationBookmark {
  readonly domain: MultiDomainObservationDomain;
  readonly conversationId: string;
  readonly lastReviewedSeq: string;
  readonly updatedAt: string;
}

export interface MultiDomainObservationBookmarkAdvance {
  readonly domain: MultiDomainObservationDomain;
  readonly conversationId: string;
  /** The bookmark value the writer read before reviewing; '0' when no bookmark exists. */
  readonly expectedSeq: string;
  readonly toSeq: string;
}

export interface MultiDomainObservationBookmarkAdvanceResult {
  readonly advanced: boolean;
  /** The stored value after the attempt (unchanged when the compare-and-set lost). */
  readonly lastReviewedSeq: string;
}

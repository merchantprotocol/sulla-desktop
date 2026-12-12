// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  MultiDomainObservationJobStatus,
  MultiDomainObservationProposal,
} from '../../memory/MultiDomainObservationContracts';

export type MultiDomainObservationApplyResult = 'applied' | 'no-op' | 'conflict' | 'already-advanced';

export interface MultiDomainObservationStoredProposal {
  readonly proposal: MultiDomainObservationProposal;
  readonly claimIdentity: string;
  readonly claimId: string;
  readonly revisionId: string;
  readonly expectedHeadRevision: string | null;
}

export interface MultiDomainObservationLease {
  readonly jobId: string;
  readonly sourceId: string;
  readonly ingestKey: string;
  readonly sourceHash: string;
  readonly attemptCount: number;
  readonly leaseOwner: string;
  readonly leaseToken: string;
  readonly fence: string;
  readonly checkpoint: MultiDomainObservationCheckpoint;
}

export interface MultiDomainObservationCheckpoint {
  readonly phase: 'pending' | 'apply';
  readonly nextIndex: number;
  readonly extractorVersion?: string;
  readonly proposals?: readonly MultiDomainObservationStoredProposal[];
}

export interface MultiDomainObservationLockedJob {
  job_id: string;
  source_id: string;
  ingest_key: string;
  status: MultiDomainObservationJobStatus;
  attempt_count: number;
  fence: string | number;
  checkpoint: unknown;
  applied_count: number;
  ignored_count: number;
  lease_owner: string;
  lease_token: string;
  source_hash: string;
}

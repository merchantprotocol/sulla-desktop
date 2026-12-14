// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { MultiDomainObservationReadRepository } from '../database/repositories/MultiDomainObservationReadRepository';
import { MultiDomainObservationRepository } from '../database/repositories/MultiDomainObservationRepository';
import type { MultiDomainObservationRecord, MultiDomainObservationWriteResult } from './MultiDomainObservationContracts';
import { MultiDomainObservationValidator, type MultiDomainObservationRawInput } from './MultiDomainObservationValidator';

/** Validates untrusted domain-memory requests and hands them to the repositories. Used by the memory tools. */
export class MultiDomainMemoryService {
  constructor(
    private readonly validator = new MultiDomainObservationValidator(),
    private readonly writes = new MultiDomainObservationRepository(),
    private readonly reads = new MultiDomainObservationReadRepository(),
  ) {}

  search(raw: MultiDomainObservationRawInput): Promise<MultiDomainObservationRecord[]> {
    return this.reads.search(this.validator.validateSearch(raw));
  }

  list(raw: MultiDomainObservationRawInput): Promise<MultiDomainObservationRecord[]> {
    return this.reads.list(this.validator.validateList(raw));
  }

  add(raw: MultiDomainObservationRawInput, writtenBy: string): Promise<MultiDomainObservationWriteResult> {
    const input = this.validator.validateAdd(raw, writtenBy);
    return this.writes.add(input, this.validator.contentHash(input.content));
  }

  mergeEvidence(raw: MultiDomainObservationRawInput, writtenBy: string): Promise<MultiDomainObservationWriteResult> {
    return this.writes.mergeEvidence(this.validator.validateMergeEvidence(raw, writtenBy));
  }

  supersede(raw: MultiDomainObservationRawInput, writtenBy: string): Promise<MultiDomainObservationWriteResult> {
    const input = this.validator.validateSupersede(raw, writtenBy);
    return this.writes.supersede(input, this.validator.contentHash(input.content));
  }

  archive(raw: MultiDomainObservationRawInput, writtenBy: string): Promise<MultiDomainObservationWriteResult> {
    return this.writes.archive(this.validator.validateArchive(raw, writtenBy));
  }
}

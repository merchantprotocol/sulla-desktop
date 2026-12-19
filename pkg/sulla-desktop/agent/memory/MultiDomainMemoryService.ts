// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { MultiDomainObservationReadRepository } from '../database/repositories/MultiDomainObservationReadRepository';
import { MultiDomainObservationRepository } from '../database/repositories/MultiDomainObservationRepository';
import type { MultiDomainObservationRecord, MultiDomainObservationWriteResult } from './MultiDomainObservationContracts';
import { MultiDomainObservationValidator, type MultiDomainObservationRawInput } from './MultiDomainObservationValidator';

/** Validates untrusted domain-memory requests and hands them to the repositories. Validation failures reject (never throw synchronously). */
export class MultiDomainMemoryService {
  constructor(
    private readonly validator = new MultiDomainObservationValidator(),
    private readonly writes = new MultiDomainObservationRepository(),
    private readonly reads = new MultiDomainObservationReadRepository(),
  ) {}

  async search(raw: MultiDomainObservationRawInput): Promise<MultiDomainObservationRecord[]> {
    return this.reads.search(this.validator.validateSearch(raw));
  }

  async list(raw: MultiDomainObservationRawInput): Promise<MultiDomainObservationRecord[]> {
    return this.reads.list(this.validator.validateList(raw));
  }

  async add(raw: MultiDomainObservationRawInput, writtenBy: string): Promise<MultiDomainObservationWriteResult> {
    const input = this.validator.validateAdd(raw, writtenBy);
    return this.writes.add(input, this.validator.contentHash(input.content));
  }

  async mergeEvidence(raw: MultiDomainObservationRawInput, writtenBy: string): Promise<MultiDomainObservationWriteResult> {
    return this.writes.mergeEvidence(this.validator.validateMergeEvidence(raw, writtenBy));
  }

  async supersede(raw: MultiDomainObservationRawInput, writtenBy: string): Promise<MultiDomainObservationWriteResult> {
    const input = this.validator.validateSupersede(raw, writtenBy);
    return this.writes.supersede(input, this.validator.contentHash(input.content));
  }

  /** Domain of an observation, or null when the id is not a stored observation. Used to attribute refused writes. */
  async domainOf(observationId: string): Promise<string | null> {
    const [first] = await this.reads.history(this.validator.validateObservationId(observationId));
    return first?.domain ?? null;
  }

  async archive(raw: MultiDomainObservationRawInput, writtenBy: string): Promise<MultiDomainObservationWriteResult> {
    return this.writes.archive(this.validator.validateArchive(raw, writtenBy));
  }
}

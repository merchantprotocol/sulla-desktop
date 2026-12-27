// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DomainWriterIdentity } from '../../shared/DomainWriterIdentity';
import { MultiDomainObservationReadRepository } from '../database/repositories/MultiDomainObservationReadRepository';
import { MultiDomainObservationRepository } from '../database/repositories/MultiDomainObservationRepository';
import type {
  MultiDomainObservationRecord,
  MultiDomainObservationWriteOptions,
  MultiDomainObservationWriteResult,
} from './MultiDomainObservationContracts';
import { MultiDomainObservationValidator, type MultiDomainObservationRawInput } from './MultiDomainObservationValidator';
import { DomainWriterSession } from './writers/DomainWriterSession';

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

  async add(
    raw: MultiDomainObservationRawInput,
    writtenBy: string,
    options?: MultiDomainObservationWriteOptions,
  ): Promise<MultiDomainObservationWriteResult> {
    const input = this.validator.validateAdd(raw, writtenBy, {
      requireProvenance: this.requiresProvenance(writtenBy, options),
    });
    return this.writes.add(input, this.validator.contentHash(input.content));
  }

  async mergeEvidence(raw: MultiDomainObservationRawInput, writtenBy: string): Promise<MultiDomainObservationWriteResult> {
    return this.writes.mergeEvidence(this.validator.validateMergeEvidence(raw, writtenBy));
  }

  async supersede(
    raw: MultiDomainObservationRawInput,
    writtenBy: string,
    options?: MultiDomainObservationWriteOptions,
  ): Promise<MultiDomainObservationWriteResult> {
    const input = this.validator.validateSupersede(raw, writtenBy, {
      requireProvenance: this.requiresProvenance(writtenBy, options),
    });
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

  /** Automatic per-domain writers must always attach full transcript provenance. */
  private requiresProvenance(writtenBy: string, options?: MultiDomainObservationWriteOptions): boolean {
    if (options?.requireProvenance) return true;
    const threadId = options?.executionThreadId ?? this.threadIdFromActor(writtenBy);
    return DomainWriterIdentity.isWriterThreadId(threadId) || DomainWriterSession.domainOfThread(threadId) !== null;
  }

  private threadIdFromActor(writtenBy: string): string | null {
    const match = /(?:^|\s)thread:(\S+)/.exec(writtenBy);
    if (match) return match[1];
    const trimmed = writtenBy.trim();
    return DomainWriterIdentity.isWriterThreadId(trimmed) ? trimmed : null;
  }
}

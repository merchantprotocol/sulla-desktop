// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MultiDomainObservationWriteResult } from '../../memory/MultiDomainObservationContracts';
import type { MultiDomainObservationRawInput } from '../../memory/MultiDomainObservationValidator';
import { DomainMemoryWriteTool } from './DomainMemoryWriteTool';

/** Adds corroborating provenance to an existing domain-memory sentence without changing it. */
export class DomainMemoryMergeEvidenceWorker extends DomainMemoryWriteTool {
  name = '';
  description = '';
  protected readonly writeAction = 'merge domain memory evidence';

  protected write(raw: MultiDomainObservationRawInput, writtenBy: string): Promise<MultiDomainObservationWriteResult> {
    return this.memory.mergeEvidence(raw, writtenBy);
  }
}

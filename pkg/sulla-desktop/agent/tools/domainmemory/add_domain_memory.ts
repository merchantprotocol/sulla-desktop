// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  MultiDomainObservationWriteOptions,
  MultiDomainObservationWriteResult,
} from '../../memory/MultiDomainObservationContracts';
import type { MultiDomainObservationRawInput } from '../../memory/MultiDomainObservationValidator';
import { DomainMemoryWriteTool } from './DomainMemoryWriteTool';

/** Adds one domain-memory sentence (with optional all-or-none provenance); a retried identical write returns the existing row. */
export class DomainMemoryAddWorker extends DomainMemoryWriteTool {
  name = '';
  description = '';
  protected readonly writeAction = 'add domain memory';

  protected write(
    raw: MultiDomainObservationRawInput,
    writtenBy: string,
    options?: MultiDomainObservationWriteOptions,
  ): Promise<MultiDomainObservationWriteResult> {
    return this.memory.add(raw, writtenBy, options);
  }
}

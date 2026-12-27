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

/** Corrects a domain-memory sentence with a new current revision; the old revision stays as history. */
export class DomainMemorySupersedeWorker extends DomainMemoryWriteTool {
  name = '';
  description = '';
  protected readonly writeAction = 'supersede domain memory';

  protected write(
    raw: MultiDomainObservationRawInput,
    writtenBy: string,
    options?: MultiDomainObservationWriteOptions,
  ): Promise<MultiDomainObservationWriteResult> {
    return this.memory.supersede(raw, writtenBy, options);
  }
}

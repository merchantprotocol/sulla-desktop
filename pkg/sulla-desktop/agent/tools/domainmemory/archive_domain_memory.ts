// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MultiDomainObservationWriteResult } from '../../memory/MultiDomainObservationContracts';
import type { MultiDomainObservationRawInput } from '../../memory/MultiDomainObservationValidator';
import { DomainMemoryWriteTool } from './DomainMemoryWriteTool';

/** Soft-archives a domain-memory observation; all revisions stay recoverable. */
export class DomainMemoryArchiveWorker extends DomainMemoryWriteTool {
  name = '';
  description = '';
  protected readonly writeAction = 'archive domain memory';

  protected write(raw: MultiDomainObservationRawInput, writtenBy: string): Promise<MultiDomainObservationWriteResult> {
    return this.memory.archive(raw, writtenBy);
  }
}

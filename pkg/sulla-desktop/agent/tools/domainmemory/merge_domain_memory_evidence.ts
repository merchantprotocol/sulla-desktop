// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MultiDomainMemoryService } from '../../memory/MultiDomainMemoryService';
import { BaseTool, ToolResponse } from '../base';
import { DomainMemoryToolResponder } from './DomainMemoryToolResponder';

/** Adds corroborating provenance to an existing domain-memory sentence without changing it. */
export class DomainMemoryMergeEvidenceWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly memory = new MultiDomainMemoryService(),
    private readonly responder = new DomainMemoryToolResponder(),
  ) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    return this.responder.run('merge domain memory evidence', () => this.memory.mergeEvidence(input ?? {}, this.responder.writer(this.executionContext, this.state?.metadata?.threadId)));
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MultiDomainMemoryService } from '../../memory/MultiDomainMemoryService';
import { BaseTool, ToolResponse } from '../base';
import { DomainMemoryToolResponder } from './DomainMemoryToolResponder';

/** Adds one domain-memory sentence with provenance; a retried identical write returns the existing row. */
export class DomainMemoryAddWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly memory = new MultiDomainMemoryService(),
    private readonly responder = new DomainMemoryToolResponder(),
  ) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    return this.responder.run('add domain memory', () => this.memory.add(input ?? {}, this.responder.writer(this.executionContext, this.state?.metadata?.threadId)));
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MultiDomainMemoryService } from '../../memory/MultiDomainMemoryService';
import { BaseTool, ToolResponse } from '../base';
import { DomainMemoryToolResponder } from './DomainMemoryToolResponder';

/** Read-only search of current domain-memory sentences in one or several domains. */
export class DomainMemorySearchWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly memory = new MultiDomainMemoryService(),
    private readonly responder = new DomainMemoryToolResponder(),
  ) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    return this.responder.run('search domain memory', () => this.memory.search(input ?? {}).then(results => ({ count: results.length, results })));
  }
}

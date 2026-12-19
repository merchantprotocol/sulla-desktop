// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { memoryWriterInboxProvider } from '../../app/Providers/MemoryWriterInboxServiceProvider';
import { MemoryDomainCatalog } from '../../memory/writerInbox/MemoryDomainCatalog';
import { BaseTool, ToolResponse } from '../base';

import type { MemoryWriterInboxService } from '../../memory/writerInbox/MemoryWriterInboxService';

/** Read-only queue-lag view of the memory writer inbox. */
export class MemoryWriterInboxStatusWorker extends BaseTool {
  name = '';
  description = '';

  constructor(private readonly inbox: () => MemoryWriterInboxService = () => memoryWriterInboxProvider.service()) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const domain = input?.domain;
    if (domain !== undefined && domain !== null && domain !== '' && !MemoryDomainCatalog.isDomain(domain)) {
      return { successBoolean: false, responseString: `Unknown memory domain: ${ String(domain) }. Use one of: ${ MemoryDomainCatalog.ALL.join(', ') }.` };
    }

    try {
      const stats = await this.inbox().stats();
      const domains = domain ? stats.domains.filter(row => row.domain === domain) : stats.domains;

      return { successBoolean: true, responseString: JSON.stringify({ ...stats, domains }, null, 2) };
    } catch (err: any) {
      return { successBoolean: false, responseString: `Failed to read memory writer inbox status: ${ err?.message ?? String(err) }` };
    }
  }
}

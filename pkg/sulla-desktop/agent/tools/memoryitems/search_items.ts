// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SubjectMemoryRetireService } from '../../memory/SubjectMemoryRetireService';
import { BaseTool, ToolResponse } from '../base';

/** Read-only lookup of subject-memory item and skill ids by text. */
export class MemorySearchItemsWorker extends BaseTool {
  name = '';
  description = '';

  constructor(private readonly memory = new SubjectMemoryRetireService()) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const query = typeof input?.query === 'string' ? input.query.trim() : '';
    if (!query) return { successBoolean: false, responseString: 'Missing required field: query.' };

    try {
      const hits = await this.memory.search({
        query,
        subject:        typeof input.subject === 'string' ? input.subject : undefined,
        includeRetired: input.include_retired === true,
        limit:          typeof input.limit === 'number' ? input.limit : undefined,
      });
      return { successBoolean: true, responseString: hits.length ? JSON.stringify(hits, null, 2) : `No subject-memory items match: ${ query }` };
    } catch (err: any) {
      return { successBoolean: false, responseString: `Failed to search memory items: ${ err?.message ?? String(err) }` };
    }
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SubjectMemoryActor, SubjectMemoryNotFoundError } from '../../app/Repositories/SubjectMemoryRecords';
import { SubjectMemoryRetireService } from '../../memory/SubjectMemoryRetireService';
import { resetV7SubjectMemoryCache } from '../../memory/V7SubjectMemory';
import { BaseTool, ToolResponse } from '../base';

/** Soft-retires one subject-memory item or skill, optionally superseding it with replacement text. */
export class MemoryRetireItemWorker extends BaseTool {
  name = '';
  description = '';

  constructor(private readonly memory = new SubjectMemoryRetireService(undefined, undefined, resetV7SubjectMemoryCache)) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const id = typeof input?.id === 'string' ? input.id.trim() : '';
    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    if (!id || !reason) return { successBoolean: false, responseString: 'Missing required fields: id and reason.' };

    try {
      const result = await this.memory.retire({
        id,
        reason,
        replacementText: typeof input.replacement_text === 'string' ? input.replacement_text : undefined,
        replacementKind: typeof input.replacement_kind === 'string' ? input.replacement_kind : undefined,
        actor:           SubjectMemoryActor.describe(this.executionContext, this.state?.metadata?.threadId),
      });
      return { successBoolean: true, responseString: JSON.stringify(result, null, 2) };
    } catch (err: any) {
      if (err instanceof SubjectMemoryNotFoundError) return { successBoolean: false, responseString: err.message };
      return { successBoolean: false, responseString: `Failed to retire memory item: ${ err?.message ?? String(err) }` };
    }
  }
}

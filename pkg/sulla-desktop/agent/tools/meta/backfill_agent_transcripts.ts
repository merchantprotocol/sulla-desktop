// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { BaseTool, ToolResponse } from '../base';
import { getSullaLogger } from '../../services/SullaLogger';

export class BackfillAgentTranscriptsWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const days = input.days === undefined ? 30 : Number(input.days);
    if (!Number.isFinite(days) || days <= 0) {
      return { successBoolean: false, responseString: 'days must be a positive number.' };
    }
    try {
      const counts = await getSullaLogger().backfillAgentTranscripts(days);
      return {
        successBoolean: counts.errors === 0,
        responseString: JSON.stringify(counts),
      };
    } catch (error) {
      const name = error instanceof Error ? error.name : 'UnknownError';
      return { successBoolean: false, responseString: `Transcript backfill failed (${ name }).` };
    }
  }
}

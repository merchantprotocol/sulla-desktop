// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { TranscriptReadRepository } from '../../app/Repositories/TranscriptReadRepository';
import { TranscriptReadService, type TranscriptReadInput } from '../../app/Services/TranscriptReadService';
import { BaseTool, ToolResponse } from '../base';

export class ReadTranscriptWorker extends BaseTool {
  name = '';
  description = '';

  constructor(private readonly transcripts: TranscriptReadService = new TranscriptReadService(new TranscriptReadRepository())) { super(); }

  protected async _validatedCall(input: TranscriptReadInput): Promise<ToolResponse> {
    const page = await this.transcripts.read(input);
    return { successBoolean: true, responseString: JSON.stringify(page, null, 2) };
  }
}

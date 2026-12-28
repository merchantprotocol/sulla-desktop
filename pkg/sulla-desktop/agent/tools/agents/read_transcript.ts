// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { TranscriptReadRepository } from '../../app/Repositories/TranscriptReadRepository';
import { BoundedTranscriptReadService, type BoundedTranscriptReadInput } from '../../app/Services/BoundedTranscriptReadService';
import { TranscriptReadService } from '../../app/Services/TranscriptReadService';
import { BaseTool, ToolResponse } from '../base';

export class ReadTranscriptWorker extends BaseTool {
  name = '';
  description = '';

  private readonly transcripts: BoundedTranscriptReadService;

  /** Accepts a plain reader (wrapped in the byte budget) or an already-bounded one. */
  constructor(transcripts: TranscriptReadService | BoundedTranscriptReadService = new TranscriptReadService(new TranscriptReadRepository())) {
    super();
    this.transcripts = transcripts instanceof BoundedTranscriptReadService ? transcripts : new BoundedTranscriptReadService(transcripts);
  }

  protected async _validatedCall(input: BoundedTranscriptReadInput): Promise<ToolResponse> {
    const page = await this.transcripts.read(input);
    // Compact JSON: the bounded reader budgets the exact compact bytes sent over the relay.
    return { successBoolean: true, responseString: JSON.stringify(page) };
  }
}

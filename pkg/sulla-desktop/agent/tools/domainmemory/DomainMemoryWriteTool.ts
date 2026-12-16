// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MultiDomainMemoryService } from '../../memory/MultiDomainMemoryService';
import type { MultiDomainObservationWriteResult } from '../../memory/MultiDomainObservationContracts';
import type { MultiDomainObservationRawInput } from '../../memory/MultiDomainObservationValidator';
import { BaseTool, ToolResponse } from '../base';
import { DomainMemoryToolResponder } from './DomainMemoryToolResponder';

/**
 * Base of the four domain-memory write tools. Every attempt (including one
 * refused by the tool's input schema before it reaches the service) is
 * reported, so a domain writer whose model gave up on a refused write does
 * not bookmark the range as saved.
 */
export abstract class DomainMemoryWriteTool extends BaseTool {
  protected abstract readonly writeAction: string;

  constructor(
    protected readonly memory = new MultiDomainMemoryService(),
    protected readonly responder = new DomainMemoryToolResponder(),
  ) {
    super();
  }

  protected parseInput(raw: unknown): Record<string, unknown> {
    try {
      return super.parseInput(raw);
    } catch (error) {
      void this.responder.reportRejectedInput(this.writeAction, raw, id => this.memory.domainOf(id));
      throw error;
    }
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const raw: MultiDomainObservationRawInput = input ?? {};

    return this.responder.runWrite(this.writeAction, raw, id => this.memory.domainOf(id),
      () => this.write(raw, this.responder.writer(this.executionContext, this.state?.metadata?.threadId)));
  }

  protected abstract write(raw: MultiDomainObservationRawInput, writtenBy: string): Promise<MultiDomainObservationWriteResult>;
}

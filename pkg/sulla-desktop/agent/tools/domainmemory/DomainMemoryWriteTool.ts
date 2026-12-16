// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MultiDomainMemoryService } from '../../memory/MultiDomainMemoryService';
import type { MultiDomainObservationWriteResult } from '../../memory/MultiDomainObservationContracts';
import type { MultiDomainObservationRawInput } from '../../memory/MultiDomainObservationValidator';
import { BaseTool, ToolResponse } from '../base';
import type { ToolResult } from '../../types';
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

  /** Raw input of each call its input schema refused, keyed by the thrown error (per call, so concurrent calls never mix). */
  private readonly rejectedInputs = new WeakMap<object, unknown>();

  /**
   * Same as BaseTool.call, except a call refused by the input schema is
   * reported (awaited) before the refusal propagates, so the writer's ledger
   * already holds it when the writer's run reads its outcomes back.
   */
  async call(rawInput: unknown): Promise<ToolResult> {
    try {
      return await super.call(rawInput);
    } catch (error) {
      if (error !== null && typeof error === 'object' && this.rejectedInputs.has(error)) {
        const raw = this.rejectedInputs.get(error);
        this.rejectedInputs.delete(error);
        await this.responder.reportRejectedInput(this.writeAction, raw, id => this.memory.domainOf(id), this.executionThreadId());
      }
      throw error;
    }
  }

  protected parseInput(raw: unknown): Record<string, unknown> {
    try {
      return super.parseInput(raw);
    } catch (error) {
      if (error !== null && typeof error === 'object') this.rejectedInputs.set(error, raw);
      throw error;
    }
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const raw: MultiDomainObservationRawInput = input ?? {};

    return this.responder.runWrite(this.writeAction, raw, id => this.memory.domainOf(id),
      () => this.write(raw, this.responder.writer(this.executionContext, this.state?.metadata?.threadId)), this.executionThreadId());
  }

  /** The thread this call executes in: the verified execution context first, then the graph state. Never a tool argument. */
  private executionThreadId(): string | null {
    const threadId = this.executionContext?.thread_id ?? this.state?.metadata?.threadId;

    return typeof threadId === 'string' && threadId.trim() ? threadId.trim() : null;
  }

  protected abstract write(raw: MultiDomainObservationRawInput, writtenBy: string): Promise<MultiDomainObservationWriteResult>;
}

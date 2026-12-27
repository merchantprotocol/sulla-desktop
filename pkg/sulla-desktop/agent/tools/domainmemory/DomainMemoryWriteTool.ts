// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DomainWriterIdentity } from '../../../shared/DomainWriterIdentity';
import { MultiDomainMemoryService } from '../../memory/MultiDomainMemoryService';
import type {
  MultiDomainObservationWriteOptions,
  MultiDomainObservationWriteResult,
} from '../../memory/MultiDomainObservationContracts';
import type { MultiDomainObservationRawInput } from '../../memory/MultiDomainObservationValidator';
import { agentContainerOwnerStamp } from '../../services/AgentContainerOwnership';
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
    const threadId = this.executionThreadId();
    const options: MultiDomainObservationWriteOptions = { executionThreadId: threadId };

    return this.responder.runWrite(this.writeAction, raw, id => this.memory.domainOf(id),
      () => this.write(raw, this.writerLabel(), options), threadId);
  }

  /**
   * True only when a domain memory writer (`memory-writer:<domain>:<epoch>`)
   * executes inside its verified shared owner container (e.g. `domain-memory-writer`).
   */
  private isSharedWriterContainerTurn(): boolean {
    const stateThreadId = this.state?.metadata?.threadId;
    if (!DomainWriterIdentity.isWriterThreadId(stateThreadId)) return false;
    const verifiedThreadId = this.executionContext?.thread_id;
    return typeof verifiedThreadId === 'string'
      && verifiedThreadId.length > 0
      && verifiedThreadId === agentContainerOwnerStamp.ownerOf(this.state?.metadata);
  }

  /**
   * The thread this call executes in: the verified execution context first,
   * except a verified shared-container domain writer run uses its domain
   * thread id so ledger attribution stays per-domain. Never a tool argument.
   */
  private executionThreadId(): string | null {
    const threadId = this.isSharedWriterContainerTurn()
      ? this.state?.metadata?.threadId
      : (this.executionContext?.thread_id ?? this.state?.metadata?.threadId);

    return typeof threadId === 'string' && threadId.trim() ? threadId.trim() : null;
  }

  private writerLabel(): string {
    const threadId = this.executionThreadId() ?? undefined;
    const context = this.executionContext && this.isSharedWriterContainerTurn()
      ? { ...this.executionContext, thread_id: threadId }
      : this.executionContext;

    return this.responder.writer(context, threadId);
  }

  protected abstract write(
    raw: MultiDomainObservationRawInput,
    writtenBy: string,
    options?: MultiDomainObservationWriteOptions,
  ): Promise<MultiDomainObservationWriteResult>;
}

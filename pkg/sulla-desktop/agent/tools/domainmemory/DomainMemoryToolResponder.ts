// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SubjectMemoryActor } from '../../app/Repositories/SubjectMemoryRecords';
import { MultiDomainObservationRepositoryError } from '../../database/repositories/MultiDomainObservationErrors';
import { MultiDomainObservationValidationError } from '../../memory/MultiDomainObservationValidator';
import type { MultiDomainObservationRawInput } from '../../memory/MultiDomainObservationValidator';
import type { MultiDomainObservationWriteResult } from '../../memory/MultiDomainObservationContracts';
import type { DomainMemoryWriteOutcomeInput } from '../../memory/writers/DomainMemoryWriteLedger';
import type { ToolResponse } from '../base';

/** Receives every domain-memory write attempt (outcome, ids and refusal code only; never content). */
export interface DomainMemoryWriteReporter {
  report(outcome: DomainMemoryWriteOutcomeInput, threadId: string | null): Promise<void>;
}

/** Resolves the domain of an observation a refused merge/supersede/archive named. */
export type ObservationDomainLookup = (observationId: string) => Promise<string | null>;

/**
 * Reports write attempts to the app's shared write ledger (read back by the
 * domain writers) and logs refusals with domain, thread and code through the
 * writers' logger (the agent's one logging path). Lazy import: the provider pulls in the writer runtime.
 */
export class ProviderDomainMemoryWriteReporter implements DomainMemoryWriteReporter {
  async report(outcome: DomainMemoryWriteOutcomeInput, threadId: string | null): Promise<void> {
    const { memoryWriterInboxProvider } = await import('../../app/Providers/MemoryWriterInboxServiceProvider');
    memoryWriterInboxProvider.writeLedger().record(outcome);
    if (outcome.ok) return;
    memoryWriterInboxProvider.logger().warn(`[MemoryWriter] ${ JSON.stringify({
      event: 'domain_write_failed', action: outcome.action, domain: outcome.domain, threadId, conversationId: outcome.conversationId, code: outcome.code,
    }) }`);
  }
}

/** Shared response shaping for the domain-memory tools: JSON on success, a plain reason on refusal. */
export class DomainMemoryToolResponder {
  constructor(private readonly reporter: DomainMemoryWriteReporter = new ProviderDomainMemoryWriteReporter()) {}

  writer(context: { agent_id?: string; job_id?: string; thread_id?: string; sub?: string } | undefined, threadId?: string): string {
    return SubjectMemoryActor.describe(context, threadId);
  }

  ok(value: unknown): ToolResponse {
    return { successBoolean: true, responseString: JSON.stringify(value, null, 2) };
  }

  async run(action: string, work: () => Promise<unknown>): Promise<ToolResponse> {
    try {
      return this.ok(await work());
    } catch (err: any) {
      return this.refusal(action, err);
    }
  }

  /**
   * A write (add, merge, supersede, archive): same response as run, plus the
   * attempt is reported so a domain writer can tell a refused write from a
   * deliberate skip. Reporting never changes the tool response.
   */
  async runWrite(
    action: string,
    raw: MultiDomainObservationRawInput,
    domainOf: ObservationDomainLookup,
    work: () => Promise<MultiDomainObservationWriteResult>,
    executionThreadId: string | null = null,
  ): Promise<ToolResponse> {
    const conversationId = this.text(raw.source_conversation_id);
    const writerThreadId = this.text(executionThreadId);
    const threadId = writerThreadId ?? this.text(raw.source_thread_id);
    try {
      const result = await work();
      await this.report({ action, domain: result?.record?.domain ?? this.text(raw.domain), conversationId, ok: true, code: null, writerThreadId }, threadId);
      return this.ok(result);
    } catch (err: any) {
      const domain = this.text(raw.domain) ?? await this.lookupDomain(raw.observation_id, domainOf);
      await this.report({ action, domain, conversationId, ok: false, code: this.code(err), writerThreadId }, threadId);
      return this.refusal(action, err);
    }
  }

  /**
   * A write refused by the tool's input schema before it ran: reported like
   * any other refused write. executionThreadId is the thread the call ran in
   * (execution context, not tool args), so a writer's refused call is
   * attributed to its run even when its arguments were unusable.
   */
  async reportRejectedInput(action: string, rawInput: unknown, domainOf: ObservationDomainLookup, executionThreadId: string | null = null): Promise<void> {
    const raw = this.object(rawInput);
    const writerThreadId = this.text(executionThreadId);
    const domain = this.text(raw.domain) ?? await this.lookupDomain(raw.observation_id, domainOf);
    await this.report({
      action, domain, conversationId: this.text(raw.source_conversation_id), ok: false, code: 'invalid_tool_input', writerThreadId,
    }, writerThreadId ?? this.text(raw.source_thread_id));
  }

  private object(value: unknown): MultiDomainObservationRawInput {
    let source = value;
    if (typeof source === 'string') {
      try {
        source = JSON.parse(source);
      } catch {
        return {};
      }
    }

    return source && typeof source === 'object' && !Array.isArray(source) ? source as MultiDomainObservationRawInput : {};
  }

  private refusal(action: string, err: any): ToolResponse {
    if (err instanceof MultiDomainObservationValidationError) {
      return { successBoolean: false, responseString: `Invalid ${ action } request (${ err.code }): ${ err.message }` };
    }
    if (err instanceof MultiDomainObservationRepositoryError) {
      const retry = err.retryable ? ' Retry after searching again.' : '';
      return { successBoolean: false, responseString: `Could not ${ action } (${ err.code }): ${ err.message }${ retry }` };
    }
    return { successBoolean: false, responseString: `Failed to ${ action }: ${ err?.message ?? String(err) }` };
  }

  /** Refusal code for the ledger and log; never the error text, which can echo memory content. */
  private code(err: any): string {
    if (err instanceof MultiDomainObservationValidationError || err instanceof MultiDomainObservationRepositoryError) return err.code;
    return err instanceof Error ? err.name : 'unknown_error';
  }

  private async lookupDomain(observationId: unknown, domainOf: ObservationDomainLookup): Promise<string | null> {
    const id = this.text(observationId);
    if (!id) return null;
    try {
      return await domainOf(id);
    } catch {
      return null;
    }
  }

  private async report(outcome: DomainMemoryWriteOutcomeInput, threadId: string | null): Promise<void> {
    try {
      await this.reporter.report(outcome, threadId);
    } catch {
      // Reporting is diagnostics; it must never turn a saved write into a failed tool call.
    }
  }

  private text(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }
}

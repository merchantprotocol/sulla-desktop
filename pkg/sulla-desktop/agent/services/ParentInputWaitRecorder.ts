// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import Logging from '../../utils/logging';
import { ConsumedInputRegistry } from './ConsumedInputRegistry';
import { InputAcknowledgementRetrier } from './InputAcknowledgementRetrier';

export type ParentInputWaitKind = 'completion' | 'orchestrator' | 'agent_inbox';
export type ParentInputWaitBoundary = 'api_prompt' | 'steer_listener' | 'claude_replay' | 'codex_resume' | 'followup';

export interface ParentInputWaitRecord {
  kind: ParentInputWaitKind;
  threadId: string;
  inputId: string;
  queuedAtMs: number;
  deferredAtMs: number;
  runId?: string;
}

export interface ParentInputWaitLogger {
  log(line: string): void;
}

export interface ParentInputWaitAcknowledger {
  acknowledge(waits: readonly ParentInputWaitRecord[], metadata?: Record<string, any>): Promise<void>;
}

export class ParentInputWaitRecorder {
  constructor(
    private readonly perf: ParentInputWaitLogger = Logging.perf,
    private readonly clock: () => number = Date.now,
    private readonly consumedInputs: ConsumedInputRegistry = new ConsumedInputRegistry(),
    private readonly acknowledgementRetrier: InputAcknowledgementRetrier = new InputAcknowledgementRetrier(perf),
    private readonly parentInputAcknowledger?: ParentInputWaitAcknowledger,
  ) {}

  deferred(input: Omit<ParentInputWaitRecord, 'deferredAtMs'> & { deferredAtMs?: number }): ParentInputWaitRecord {
    const record: ParentInputWaitRecord = {
      ...input,
      queuedAtMs: this.timestamp(input.queuedAtMs),
      deferredAtMs: this.timestamp(input.deferredAtMs ?? this.clock()),
      threadId: String(input.threadId),
      inputId: String(input.inputId),
      ...(input.runId ? { runId: String(input.runId) } : {}),
    };
    this.perf.log(`[ParentInputWait] event=deferred kind=${ record.kind } threadId=${ this.id(record.threadId) } inputId=${ this.id(record.inputId) } queuedAtMs=${ record.queuedAtMs } deferredAtMs=${ record.deferredAtMs }${ record.runId ? ` runId=${ this.id(record.runId) }` : '' }`);
    return record;
  }

  injected(record: ParentInputWaitRecord, injectedAtMs = this.clock()): void {
    this.perf.log(`[ParentInputWait] event=injected kind=${ record.kind } threadId=${ this.id(record.threadId) } inputId=${ this.id(record.inputId) } injectedAtMs=${ this.timestamp(injectedAtMs) }${ record.runId ? ` runId=${ this.id(record.runId) }` : '' }`);
  }

  consumed(record: ParentInputWaitRecord, boundary: ParentInputWaitBoundary, consumedAtMs = this.clock()): number {
    // This boundary means the provider consumed the input; it does not mean
    // that the independent source row has been durably acknowledged yet.
    this.consumedInputs.recordConsumed(record.inputId);
    const consumed = this.timestamp(consumedAtMs);
    const queuedAt = this.timestamp(record.queuedAtMs);
    const deferredAt = this.timestamp(record.deferredAtMs);
    const dwell = Math.max(0, consumed - deferredAt);
    const queueWait = Math.max(0, deferredAt - queuedAt);
    const totalWait = Math.max(0, consumed - queuedAt);
    this.perf.log(`[ParentInputWait] event=delivered kind=${ record.kind } threadId=${ this.id(record.threadId) } inputId=${ this.id(record.inputId) } queuedAtMs=${ queuedAt } deferredAtMs=${ deferredAt } consumedAtMs=${ consumed } queueWaitMs=${ queueWait } dwellMs=${ dwell } totalWaitMs=${ totalWait } boundary=${ boundary } consumed=true${ record.runId ? ` runId=${ this.id(record.runId) }` : '' }`);
    return dwell;
  }

  /** @deprecated Use consumed() to distinguish provider consumption from source-row acknowledgement. */
  delivered(record: ParentInputWaitRecord, boundary: ParentInputWaitBoundary, consumedAtMs = this.clock()): number {
    return this.consumed(record, boundary, consumedAtMs);
  }

  recordConsumed(inputIds: string | readonly string[]): void {
    this.consumedInputs.recordConsumed(inputIds);
  }

  isConsumed(inputId: string): Promise<boolean> {
    return this.consumedInputs.isConsumed(inputId);
  }

  async acknowledgeConsumed(inputIds: readonly string[], acknowledge: () => Promise<void> | void): Promise<boolean> {
    this.consumedInputs.recordConsumed(inputIds);
    const acknowledged = await this.acknowledgementRetrier.acknowledge(inputIds, async() => {
      await this.consumedInputs.persistConsumed(inputIds);
      await acknowledge();
    });
    if (acknowledged) await this.consumedInputs.recordAcknowledged(inputIds).catch(() => undefined);
    return acknowledged;
  }

  acknowledgeParentInputWaits(waits: readonly ParentInputWaitRecord[], metadata?: Record<string, any>): Promise<void> {
    if (!this.parentInputAcknowledger) throw new Error('No parent-input acknowledger is configured.');
    return this.parentInputAcknowledger.acknowledge(waits, metadata);
  }

  private timestamp(value: number): number {
    return Number.isFinite(value) ? Math.trunc(value) : this.clock();
  }

  private id(value: string): string {
    return String(value).replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 200) || 'unknown';
  }
}

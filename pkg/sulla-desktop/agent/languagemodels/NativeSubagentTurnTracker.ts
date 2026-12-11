// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'crypto';

import type { NativeSubagentActivityRegistry, NativeSubagentProvider, NativeSubagentTerminalState } from '../app/Services/NativeSubagentActivityRegistry';
import type { NativeSubagentToolClassifier } from './NativeSubagentToolClassifier';

/** One provider turn's bridge from tool start/result events to the native sub-agent registry. */
export class NativeSubagentTurnTracker {
  private readonly tracked = new Set<string>();

  constructor(
    private readonly registry: Pick<NativeSubagentActivityRegistry, 'start' | 'complete' | 'settleTurn'>,
    private readonly classifier: Pick<NativeSubagentToolClassifier, 'classify'>,
    private readonly provider: NativeSubagentProvider,
    private readonly threadId: string | undefined,
    readonly turnId: string = randomUUID(),
    /** Provider tool policy: a call the provider will deny never runs, so it never becomes a row. */
    private readonly allowed: (toolName: string) => boolean = () => true,
  ) {}

  onStart(toolUseId: string | undefined, toolName: string | undefined, input: unknown): void {
    if (!this.threadId || !toolUseId || !toolName || !this.allowed(toolName)) return;
    const descriptor = this.classifier.classify(this.provider, toolName, input);
    if (!descriptor) return;
    this.tracked.add(toolUseId);
    this.registry.start({ threadId: this.threadId, invocationId: toolUseId, provider: this.provider, role: descriptor.role, label: descriptor.label, turnId: this.turnId });
  }

  onEnd(toolUseId: string | undefined, isError: boolean): void {
    if (!this.threadId || !toolUseId || !this.tracked.delete(toolUseId)) return;
    this.registry.complete(this.threadId, toolUseId, isError ? 'failed' : 'done');
  }

  /** Await a provider turn and settle rows it never reported a result for: stopped (outcome unknown) or failed when the turn errored. */
  async run<T>(signal: AbortSignal | undefined, turn: Promise<T>): Promise<T> {
    try {
      const result = await turn;
      this.settle('stopped');
      return result;
    } catch (error) {
      this.settle(signal?.aborted ? 'stopped' : 'failed');
      throw error;
    }
  }

  /** Called when the provider turn ends for any reason; nothing from this turn may stay `working`. */
  settle(state: NativeSubagentTerminalState): void {
    if (!this.threadId) return;
    this.tracked.clear();
    this.registry.settleTurn(this.threadId, this.turnId, state);
  }
}

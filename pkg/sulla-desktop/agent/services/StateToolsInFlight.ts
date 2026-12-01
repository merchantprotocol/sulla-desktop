// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { blockingTool, type RunToolInFlight } from './RunLivenessClock';

const LEDGER_KEY = Symbol.for('sulla.stateToolsInFlight');

/**
 * The tool calls one graph state has started and not finished. Unlike the
 * shared run-activity keys (which a sub-agent inherits from its parent), this
 * belongs to exactly one state, so a watchdog on that state can tell "busy in a
 * long tool" from "idle". Stored under a non-enumerable symbol: it is never
 * persisted with thread state and never copied into a child state.
 */
export class StateToolsInFlight {
  private readonly calls = new Map<string, RunToolInFlight>();

  /** The ledger for this state's metadata, created on first use. */
  static of(metadata: object): StateToolsInFlight {
    const existing = StateToolsInFlight.peek(metadata);
    if (existing) return existing;
    const ledger = new StateToolsInFlight();
    Object.defineProperty(metadata, LEDGER_KEY, { value: ledger, enumerable: false, configurable: true, writable: false });
    return ledger;
  }

  /** The ledger if this state ever started a tool. */
  static peek(metadata: unknown): StateToolsInFlight | undefined {
    if (!metadata || typeof metadata !== 'object') return undefined;
    const ledger = (metadata as Record<symbol, unknown>)[LEDGER_KEY];
    return ledger instanceof StateToolsInFlight ? ledger : undefined;
  }

  started(callId: string, name: string, startedAt: number): void {
    if (!this.calls.has(callId)) this.calls.set(callId, { name: name || 'a tool', startedAt });
  }

  finished(callId: string): void {
    this.calls.delete(callId);
  }

  /** The call this state is blocked on: a human wait first, then the oldest. */
  blocking(): RunToolInFlight | undefined {
    return blockingTool(this.calls.values());
  }
}

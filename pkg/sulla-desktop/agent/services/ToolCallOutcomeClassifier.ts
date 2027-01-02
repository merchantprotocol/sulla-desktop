// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * One signal that a stored tool-call outcome object reports a failure. The
 * repository turns these into a SQL predicate and the service checks them in
 * Node, so "failed only" means the same thing in the database and on screen.
 */
export type ToolCallFailureSignal =
  | { kind: 'equals'; field: string; value: string }
  | { kind: 'present'; field: string; ignore?: readonly string[] }
  | { kind: 'oneOf'; field: string; values: readonly string[] }
  | { kind: 'nonZeroNumber'; field: string };

/**
 * Decides whether a tool call worked or failed, for every stored shape:
 * Sulla ToolExecutor results ({ success:false } / { successBoolean:false } /
 * { error }), provider-CLI results logged by ProviderToolTranscript
 * ({ error } / { result, error }), Claude tool_result blocks ({ is_error }),
 * Codex items ({ status:'failed'|'error', exit_code != 0, error }) and chat
 * tool rows ({ status, error }).
 */
export class ToolCallOutcomeClassifier {
  readonly signals: readonly ToolCallFailureSignal[] = Object.freeze([
    { kind: 'equals', field: 'success', value: 'false' },
    { kind: 'equals', field: 'successBoolean', value: 'false' },
    { kind: 'equals', field: 'isError', value: 'true' },
    { kind: 'equals', field: 'is_error', value: 'true' },
    { kind: 'present', field: 'error', ignore: ['null'] }, // Legacy Codex transcript rows may contain JSON null stringified as "null".
    { kind: 'oneOf', field: 'status', values: ['failed', 'error'] },
    { kind: 'nonZeroNumber', field: 'exit_code' },
  ] as ToolCallFailureSignal[]);

  /** True when the outcome object carries any failure signal. */
  isFailed(outcome: unknown): boolean {
    if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) return false;
    const record = outcome as Record<string, unknown>;
    return this.signals.some(signal => this.matches(signal, record));
  }

  private matches(signal: ToolCallFailureSignal, record: Record<string, unknown>): boolean {
    const value = record[signal.field];
    switch (signal.kind) {
    case 'equals': return value !== undefined && value !== null && String(value) === signal.value;
    case 'present': return value !== undefined && value !== null && value !== '' && value !== false &&
      !(typeof value === 'string' && signal.ignore?.includes(value));
    case 'oneOf': return typeof value === 'string' && signal.values.includes(value);
    case 'nonZeroNumber': return typeof value === 'number' && value !== 0;
    default: return false;
    }
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FailureMessageSanitizer } from './FailureMessageSanitizer.js';

export type ToolCallFailureReason =
  | 'success_false'
  | 'ok_false'
  | 'exit_code'
  | 'error_payload'
  | 'command_failed_text';

/** A tool/function result that the classifier decided is a failure. */
export interface ToolCallFailure {
  reason:    ToolCallFailureReason;
  /** Sanitized (redacted + truncated) human-readable failure text. */
  message:   string;
  exitCode?: number;
}

/**
 * Decides whether a tool-call or function result is a failure, whatever
 * envelope it arrived in. Shapes covered:
 *
 * - `{ success: false }`, `{ successBoolean: false }`, `{ ok: false }`
 * - non-zero numeric `exitCode` / `exit_code`
 * - bare `{ error: '...' }` / `{ error: { message } }` payloads with no success flag
 * - text that starts with `Command failed with exit code N`
 * - nested envelopes: the Tool API wraps `BaseTool.call` output as
 *   `{ success: true, result: { toolName, success: false, result: '<message>' } }`,
 *   function_run puts structured outputs under `outputs`, and results may be
 *   JSON-encoded strings.
 *
 * Domain fields like `status: 'failed'` are deliberately NOT treated as
 * failures: read-only inspection tools (check_agent_jobs, routine reports)
 * legitimately return them as data.
 */
export class ToolCallFailureClassifier {
  private static readonly COMMAND_FAILED = /^\s*Command failed with exit code\s+(-?\d+)/i;
  private static readonly MESSAGE_KEYS = ['result', 'responseString', 'error', 'message', 'stderr'] as const;
  private static readonly NO_DETAILS = 'Tool reported failure without details.';

  constructor(
    private readonly sanitizer: FailureMessageSanitizer = new FailureMessageSanitizer(500),
    private readonly maxDepth = 8,
  ) {}

  /** True when `result` is a failure. */
  isFailure(result: unknown): boolean {
    return this.classify(result) !== undefined;
  }

  /** The failure found in `result`, or undefined when the result is a success. */
  classify(result: unknown): ToolCallFailure | undefined {
    return this.classifyAt(result, 0, false);
  }

  /**
   * @param underDeclaredSuccess an enclosing envelope said `success/ok: true`,
   *   so nested values are tool DATA: only explicit failure flags count, never a
   *   bare `error` field (e.g. a check_agent_jobs view describing a failed job).
   */
  private classifyAt(value: unknown, depth: number, underDeclaredSuccess: boolean): ToolCallFailure | undefined {
    if (depth > this.maxDepth) return undefined;

    if (typeof value === 'string') return this.classifyText(value, depth, underDeclaredSuccess);
    if (!this.isRecord(value)) return undefined;

    const own = this.classifyRecord(value, underDeclaredSuccess);
    if (own) return own;

    const nestedUnderSuccess = underDeclaredSuccess || this.declaresSuccess(value);

    // Look inside the envelopes that carry the real tool result.
    for (const key of ['result', 'outputs', 'output'] as const) {
      if (!(key in value)) continue;
      const nested = this.classifyAt(value[key], depth + 1, nestedUnderSuccess && !this.isEnvelope(value[key]));
      if (nested) return nested;
    }

    return undefined;
  }

  private classifyText(text: string, depth: number, underDeclaredSuccess: boolean): ToolCallFailure | undefined {
    const parsed = this.parseJson(text);
    if (parsed !== undefined) return this.classifyAt(parsed, depth + 1, underDeclaredSuccess && !this.isEnvelope(parsed));

    const match = ToolCallFailureClassifier.COMMAND_FAILED.exec(text);
    if (!match) return undefined;

    return {
      reason:   'command_failed_text',
      message:  this.sanitizer.sanitize(text),
      exitCode: Number(match[1]),
    };
  }

  private classifyRecord(record: Record<string, unknown>, underDeclaredSuccess: boolean): ToolCallFailure | undefined {
    if (record.success === false || record.successBoolean === false) {
      return this.failure('success_false', record);
    }
    if (record.ok === false) {
      return this.failure('ok_false', record);
    }

    const exitCode = this.exitCode(record);
    if (exitCode !== undefined && exitCode !== 0) {
      return this.failure('exit_code', record, exitCode);
    }

    if (!underDeclaredSuccess && !this.declaresSuccess(record) && this.hasErrorValue(record.error)) {
      return this.failure('error_payload', record);
    }

    return undefined;
  }

  private failure(reason: ToolCallFailureReason, record: Record<string, unknown>, exitCode?: number): ToolCallFailure {
    const detail = this.messageOf(record, 0) ?? ToolCallFailureClassifier.NO_DETAILS;
    if (exitCode === undefined) {
      const fromText = ToolCallFailureClassifier.COMMAND_FAILED.exec(detail);
      if (fromText) exitCode = Number(fromText[1]);
    }
    const withCode = exitCode !== undefined && !detail.includes(String(exitCode))
      ? `Exit code ${ exitCode }: ${ detail }`
      : detail;

    return {
      reason,
      message: this.sanitizer.sanitize(withCode),
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
  }

  /** First non-empty failure text from the record or the envelopes it wraps. */
  private messageOf(value: unknown, depth: number): string | undefined {
    if (depth > this.maxDepth) return undefined;
    if (typeof value === 'string') {
      const parsed = this.parseJson(value);
      if (parsed !== undefined) return this.messageOf(parsed, depth + 1) ?? (value.trim() || undefined);

      return value.trim() ? value : undefined;
    }
    if (!this.isRecord(value)) return undefined;

    for (const key of ToolCallFailureClassifier.MESSAGE_KEYS) {
      const candidate = value[key];
      if (typeof candidate === 'string' && candidate.trim()) {
        const parsed = this.parseJson(candidate);

        return parsed !== undefined ? (this.messageOf(parsed, depth + 1) ?? candidate) : candidate;
      }
      if (this.isRecord(candidate)) {
        const nested = this.messageOf(candidate, depth + 1);
        if (nested) return nested;
      }
    }

    return undefined;
  }

  private declaresSuccess(record: Record<string, unknown>): boolean {
    return record.success === true || record.successBoolean === true || record.ok === true;
  }

  /** A transport envelope (Tool API / BaseTool shape), as opposed to tool data. */
  private isEnvelope(value: unknown): boolean {
    if (!this.isRecord(value)) return false;

    return 'success' in value || 'successBoolean' in value || 'toolName' in value;
  }

  private exitCode(record: Record<string, unknown>): number | undefined {
    for (const key of ['exitCode', 'exit_code'] as const) {
      const raw = record[key];
      const numeric = typeof raw === 'string' && /^-?\d+$/.test(raw.trim()) ? Number(raw) : raw;
      if (typeof numeric === 'number' && Number.isFinite(numeric)) return numeric;
    }

    return undefined;
  }

  private hasErrorValue(error: unknown): boolean {
    if (typeof error === 'string') return error.trim().length > 0;
    if (this.isRecord(error)) return Object.keys(error).length > 0;

    return error === true;
  }

  private parseJson(text: string): unknown {
    const trimmed = text.trim();
    if (!(trimmed.startsWith('{') && trimmed.endsWith('}'))) return undefined;
    try {
      return JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }
}

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FrozenScopeNameValidator } from './FrozenScopeNameValidator';
import { TelemetryCursorCodec } from './TelemetryCursorCodec';
import type {
  ScopeCreateRequest,
  ScopeListRequest,
  ScopeShowRequest,
  TelemetryActionRequest,
  TelemetryCostRequest,
  TelemetryResult,
  TelemetryScopeSelector,
  TelemetrySummaryRequest,
  TelemetryTimelineCursor,
  TelemetryTimelineRequest,
  TelemetryValidationError,
  TelemetryValidationErrorCode,
} from './TelemetryTypes';

export interface TelemetryRequestValidatorLimits {
  readonly defaultLimit: number;
  readonly maxLimit: number;
  readonly defaultOutputLimit: number;
  readonly maxOutputLimit: number;
  readonly maxSeedIds: number;
  readonly maxIdLength: number;
}

export const DEFAULT_TELEMETRY_REQUEST_LIMITS: TelemetryRequestValidatorLimits = Object.freeze({
  defaultLimit:       50,
  maxLimit:           500,
  defaultOutputLimit: 16_384,
  maxOutputLimit:     262_144,
  maxSeedIds:         50,
  maxIdLength:        256,
});

/**
 * Strictly validates inputs for session telemetry operations (`summary`,
 * `timeline`, `action`, `cost`) including the Epic C frozen-scope conflict
 * hook. Never throws unhandled exceptions; always returns typed results.
 */
export class TelemetryRequestValidator {
  private static readonly ISO_8601_UTC_OR_OFFSET_RE =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;
  private static readonly CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
  private static readonly MAX_SCOPE_LIST_OFFSET = 100_000;

  /**
   * Keys forbidden whenever `scope` is supplied to a read/export operation
   * (`summary`, `timeline`, `action`, `cost`, `export`) — Epic C A4 override rejection.
   */
  private static readonly SCOPE_OVERRIDE_CONFLICT_KEYS: readonly string[] = Object.freeze([
    // Selection / filter keys
    'id',
    'ids',
    'conversationId',
    'conversation_id',
    'conversationIds',
    'jobId',
    'job_id',
    'jobIds',
    'threadId',
    'thread_id',
    'threadIds',
    'seedIds',
    'excludeConversationIds',
    'exclude_conversation_ids',
    'agent',
    'agentId',
    'tool',
    'failedOnly',
    'query',
    'depthCap',
    'threadCap',
    // Cutoff keys
    'through',
    'since',
    'before',
    'throughTranscriptId',
    'through_transcript_id',
    'throughChatSeq',
    'through_chat_seq',
    'from',
    'to',
    'until',
    'hours',
    // Pricing keys
    'pricing',
    'pricingContext',
    'pricingSnapshot',
    'pricingCatalog',
    'pricingVersion',
    'pricingCatalogVersion',
    'pricingHash',
    'pricingCatalogHash',
    'pricingReferenceTime',
    'referenceTime',
    'pricingRules',
    'rates',
    'profile_id',
    // Outcome keys
    'outcomes',
    'outcomesFile',
    'outcomes_file',
    'outcomeInventory',
  ]);

  /**
   * Window, watermark-spoof, and pricing override keys rejected on `scope_create`
   * (MF-1 & A4).
   */
  private static readonly SCOPE_CREATE_FORBIDDEN_KEYS: readonly string[] = Object.freeze([
    'since',
    'before',
    'from',
    'to',
    'until',
    'hours',
    'throughTranscriptId',
    'through_transcript_id',
    'throughChatSeq',
    'through_chat_seq',
    'pricing',
    'pricingContext',
    'pricingSnapshot',
    'pricingCatalog',
    'pricingVersion',
    'pricingCatalogVersion',
    'pricingHash',
    'pricingCatalogHash',
    'pricingReferenceTime',
    'referenceTime',
    'pricingRules',
    'rates',
    'profile_id',
    'outcomeInventory',
  ]);

  constructor(
    private readonly cursorCodec: TelemetryCursorCodec = new TelemetryCursorCodec(),
    private readonly limits: TelemetryRequestValidatorLimits = DEFAULT_TELEMETRY_REQUEST_LIMITS,
    private readonly scopeNameValidator: FrozenScopeNameValidator = new FrozenScopeNameValidator(),
  ) {}

  /** Validates a `summary` telemetry request. */
  validateSummary(raw: unknown): TelemetryResult<TelemetrySummaryRequest> {
    const record = this.requireObject(raw);
    if (!record.ok) return record;

    const selector = this.validateScopeSelector(record.value, true);
    if (!selector.ok) return selector;

    const includeCost = this.validateOptionalBoolean(record.value.includeCost, 'includeCost', true);
    if (!includeCost.ok) return includeCost;

    const includeDiagnostics = this.validateOptionalBoolean(record.value.includeDiagnostics, 'includeDiagnostics', true);
    if (!includeDiagnostics.ok) return includeDiagnostics;

    const outcomesInput = this.validateOutcomesInputs(record.value);
    if (!outcomesInput.ok) return outcomesInput;

    return {
      ok:    true,
      value: {
        ...selector.value,
        includeCost:        includeCost.value,
        includeDiagnostics: includeDiagnostics.value,
        outcomes:           outcomesInput.value.outcomes,
        outcomesFile:       outcomesInput.value.outcomesFile,
      },
    };
  }

  /** Validates a `timeline` telemetry request. */
  validateTimeline(raw: unknown): TelemetryResult<TelemetryTimelineRequest> {
    const record = this.requireObject(raw);
    if (!record.ok) return record;

    const selector = this.validateScopeSelector(record.value, true);
    if (!selector.ok) return selector;

    const limit = this.validateIntegerRange(
      record.value.limit,
      'limit',
      1,
      this.limits.maxLimit,
      this.limits.defaultLimit,
      'INVALID_LIMIT',
    );
    if (!limit.ok) return limit;

    const outputLimit = this.validateIntegerRange(
      record.value.outputLimit,
      'outputLimit',
      1,
      this.limits.maxOutputLimit,
      this.limits.defaultOutputLimit,
      'INVALID_OUTPUT_LIMIT',
    );
    if (!outputLimit.ok) return outputLimit;

    let after: string | null = null;
    let afterCursor: TelemetryTimelineCursor | null = null;
    if (record.value.after !== undefined) {
      const decoded = this.cursorCodec.decodeCursor(record.value.after, 'after');
      if (!decoded.ok) return decoded;
      after = record.value.after as string;
      afterCursor = decoded.value;
    }

    const includeInputs = this.validateOptionalBoolean(record.value.includeInputs, 'includeInputs', false);
    if (!includeInputs.ok) return includeInputs;

    const includeOutputs = this.validateOptionalBoolean(record.value.includeOutputs, 'includeOutputs', false);
    if (!includeOutputs.ok) return includeOutputs;

    return {
      ok:    true,
      value: {
        ...selector.value,
        limit:          limit.value,
        after,
        afterCursor,
        includeInputs:  includeInputs.value,
        includeOutputs: includeOutputs.value,
        outputLimit:    outputLimit.value,
      },
    };
  }

  /** Validates an `action` detail telemetry request. */
  validateAction(raw: unknown): TelemetryResult<TelemetryActionRequest> {
    const record = this.requireObject(raw);
    if (!record.ok) return record;

    const parsedAction = this.cursorCodec.decodeActionId(record.value.actionId, 'actionId');
    if (!parsedAction.ok) return parsedAction;

    // Optional scope or raw selectors are still checked for Epic C conflicts.
    const selector = this.validateScopeSelector(record.value, false);
    if (!selector.ok) return selector;

    const outputLimit = this.validateIntegerRange(
      record.value.outputLimit,
      'outputLimit',
      1,
      this.limits.maxOutputLimit,
      this.limits.defaultOutputLimit,
      'INVALID_OUTPUT_LIMIT',
    );
    if (!outputLimit.ok) return outputLimit;

    const includeInputs = this.validateOptionalBoolean(record.value.includeInputs, 'includeInputs', true);
    if (!includeInputs.ok) return includeInputs;

    const includeOutputs = this.validateOptionalBoolean(record.value.includeOutputs, 'includeOutputs', true);
    if (!includeOutputs.ok) return includeOutputs;

    return {
      ok:    true,
      value: {
        actionId:       record.value.actionId as string,
        parsedActionId: parsedAction.value,
        scopeName:      selector.value.scopeName,
        seedIds:        selector.value.seedIds,
        through:        selector.value.through,
        includeInputs:  includeInputs.value,
        includeOutputs: includeOutputs.value,
        outputLimit:    outputLimit.value,
      },
    };
  }

  /** Validates a `cost` telemetry request. */
  validateCost(raw: unknown): TelemetryResult<TelemetryCostRequest> {
    const record = this.requireObject(raw);
    if (!record.ok) return record;

    const selector = this.validateScopeSelector(record.value, true);
    if (!selector.ok) return selector;

    const outcomesInput = this.validateOutcomesInputs(record.value);
    if (!outcomesInput.ok) return outcomesInput;

    return {
      ok:    true,
      value: {
        ...selector.value,
        outcomes:     outcomesInput.value.outcomes,
        outcomesFile: outcomesInput.value.outcomesFile,
      },
    };
  }

  /**
   * Validates a `scope_create` request (MF-1): combines `scope` with seed
   * selectors, optional `through`, and optional `outcomes`/`outcomesFile`,
   * while strictly rejecting window/watermark overrides (`since`, `before`,
   * `from`, `to`, `until`, `hours`, sequence watermarks) and ALL pricing
   * override keys.
   */
  validateScopeCreate(raw: unknown): TelemetryResult<ScopeCreateRequest> {
    const recordResult = this.requireObject(raw);
    if (!recordResult.ok) return recordResult;
    const record = recordResult.value;

    const scopeName = this.scopeNameValidator.validate(record.scope, 'scope');
    if (!scopeName.ok) return scopeName;

    for (const forbiddenKey of TelemetryRequestValidator.SCOPE_CREATE_FORBIDDEN_KEYS) {
      if (record[forbiddenKey] !== undefined) {
        return this.fail(
          'SCOPE_CONFLICT',
          `Cannot pass "${ forbiddenKey }" when creating a frozen scope.`,
          forbiddenKey,
        );
      }
    }

    const rawSelectors = this.validateRawSelectors(record, true);
    if (!rawSelectors.ok) return rawSelectors;

    const outcomesInput = this.validateOutcomesInputs(record);
    if (!outcomesInput.ok) return outcomesInput;

    return {
      ok:    true,
      value: {
        scopeName:      scopeName.value,
        seedIds:        rawSelectors.value.seedIds,
        id:             rawSelectors.value.id,
        ids:            rawSelectors.value.ids,
        conversationId: rawSelectors.value.conversationId,
        jobId:          rawSelectors.value.jobId,
        through:        rawSelectors.value.through,
        outcomes:       outcomesInput.value.outcomes,
        outcomesFile:   outcomesInput.value.outcomesFile,
      },
    };
  }

  /** Validates a `scope_list` request (`limit`, `offset`). */
  validateScopeList(raw: unknown): TelemetryResult<ScopeListRequest> {
    const recordResult = this.requireObject(raw ?? {});
    if (!recordResult.ok) return recordResult;
    const record = recordResult.value;

    const limit = this.validateIntegerRange(
      record.limit,
      'limit',
      1,
      this.limits.maxLimit,
      this.limits.defaultLimit,
      'INVALID_LIMIT',
    );
    if (!limit.ok) return limit;

    const offset = this.validateIntegerRange(
      record.offset,
      'offset',
      0,
      TelemetryRequestValidator.MAX_SCOPE_LIST_OFFSET,
      0,
      'INVALID_OPTION',
    );
    if (!offset.ok) return offset;

    return {
      ok:    true,
      value: {
        limit:  limit.value,
        offset: offset.value,
      },
    };
  }

  /** Validates a `scope_show` request (`scope`). */
  validateScopeShow(raw: unknown): TelemetryResult<ScopeShowRequest> {
    const recordResult = this.requireObject(raw);
    if (!recordResult.ok) return recordResult;
    const record = recordResult.value;

    const scope = this.validateNonEmptyId(record.scope, 'scope', 'INVALID_SCOPE');
    if (!scope.ok) return scope;

    return {
      ok:    true,
      value: {
        scopeName: scope.value,
      },
    };
  }

  /**
   * Validates scope vs raw selector mutual exclusivity (Epic C A4 hook) and
   * normalizes `id`, `ids`, `conversationId`, `jobId`, and `through`.
   */
  validateScopeSelector(
    record: Record<string, unknown>,
    requireSelector: boolean,
  ): TelemetryResult<TelemetryScopeSelector> {
    const hasScope = record.scope !== undefined;

    if (hasScope) {
      const scope = this.validateNonEmptyId(record.scope, 'scope', 'INVALID_SCOPE');
      if (!scope.ok) return scope;

      const conflictKey = this.findScopeOverrideConflict(record);
      if (conflictKey !== null) {
        return this.fail(
          'SCOPE_CONFLICT',
          `Cannot combine "scope" with override parameter "${ conflictKey }". Frozen scopes carry immutable selectors, watermarks, pricing snapshots, and outcomes.`,
          'scope',
        );
      }

      return {
        ok:    true,
        value: {
          scopeName:      scope.value,
          seedIds:        [],
          id:             null,
          ids:            [],
          conversationId: null,
          jobId:          null,
          through:        null,
        },
      };
    }

    return this.validateRawSelectors(record, requireSelector);
  }

  private findScopeOverrideConflict(record: Record<string, unknown>): string | null {
    for (const key of TelemetryRequestValidator.SCOPE_OVERRIDE_CONFLICT_KEYS) {
      if (record[key] !== undefined) {
        return key;
      }
    }
    return null;
  }

  private validateRawSelectors(
    record: Record<string, unknown>,
    requireSelector: boolean,
  ): TelemetryResult<TelemetryScopeSelector> {
    const id = record.id !== undefined ? this.validateNonEmptyId(record.id, 'id', 'INVALID_ID') : null;
    if (id && !id.ok) return id;

    const conversationId = record.conversationId !== undefined
      ? this.validateNonEmptyId(record.conversationId, 'conversationId', 'INVALID_ID')
      : null;
    if (conversationId && !conversationId.ok) return conversationId;

    const jobId = record.jobId !== undefined
      ? this.validateNonEmptyId(record.jobId, 'jobId', 'INVALID_ID')
      : null;
    if (jobId && !jobId.ok) return jobId;

    const ids = record.ids !== undefined ? this.validateIdArray(record.ids, 'ids') : null;
    if (ids && !ids.ok) return ids;

    const through = record.through !== undefined ? this.validateIsoTimestamp(record.through, 'through') : null;
    if (through && !through.ok) return through;

    const combined: string[] = [];
    const seen = new Set<string>();
    const append = (value: string | null): void => {
      if (value && !seen.has(value)) {
        seen.add(value);
        combined.push(value);
      }
    };

    append(id ? id.value : null);
    append(conversationId ? conversationId.value : null);
    append(jobId ? jobId.value : null);
    if (ids) {
      for (const entry of ids.value) append(entry);
    }

    if (combined.length > this.limits.maxSeedIds) {
      return this.fail(
        'INVALID_IDS',
        `At most ${ this.limits.maxSeedIds } seed IDs may be provided in one request.`,
        'ids',
      );
    }

    if (requireSelector && combined.length === 0) {
      return this.fail(
        'MISSING_SELECTOR',
        'Provide "scope", or at least one non-empty selector ("id", "ids", "conversationId", or "jobId").',
        'id',
      );
    }

    return {
      ok:    true,
      value: {
        scopeName:      null,
        seedIds:        combined,
        id:             id ? id.value : null,
        ids:            ids ? ids.value : [],
        conversationId: conversationId ? conversationId.value : null,
        jobId:          jobId ? jobId.value : null,
        through:        through ? through.value : null,
      },
    };
  }

  /** Strictly validates an ISO-8601 timestamp with explicit UTC (`Z`) or numeric offset, preserving 6-digit microsecond precision. */
  validateIsoTimestamp(raw: unknown, field = 'through'): TelemetryResult<string> {
    if (typeof raw !== 'string') {
      return this.fail('INVALID_THROUGH', `"${ field }" must be an ISO-8601 timestamp string.`, field);
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed !== raw) {
      return this.fail('INVALID_THROUGH', `"${ field }" must be a non-empty ISO-8601 timestamp without surrounding whitespace.`, field);
    }

    const match = TelemetryRequestValidator.ISO_8601_UTC_OR_OFFSET_RE.exec(trimmed);
    if (!match) {
      return this.fail(
        'INVALID_THROUGH',
        `"${ field }" must be a valid ISO-8601 timestamp with timezone (e.g. "2026-12-17T05:00:00Z").`,
        field,
      );
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const rawFrac = match[7] ?? '';
    const tz = match[8];

    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return this.fail('INVALID_THROUGH', `"${ field }" contains out-of-range calendar or clock values.`, field);
    }

    // Verify exact calendar date (reject e.g. 2026-02-30 which Date.parse silently rolls over).
    const calendarCheck = new Date(Date.UTC(year, month - 1, day));
    if (
      calendarCheck.getUTCFullYear() !== year
      || calendarCheck.getUTCMonth() !== month - 1
      || calendarCheck.getUTCDate() !== day
    ) {
      return this.fail('INVALID_THROUGH', `"${ field }" is not a valid calendar date.`, field);
    }

    let offsetMs = 0;
    if (tz !== 'Z') {
      const tzHour = Number(tz.slice(1, 3));
      const tzMinute = Number(tz.slice(4, 6));
      if (tzHour > 23 || tzMinute > 59) {
        return this.fail('INVALID_THROUGH', `"${ field }" has an invalid timezone offset.`, field);
      }
      const sign = tz[0] === '+' ? 1 : -1;
      offsetMs = sign * ((tzHour * 60) + tzMinute) * 60_000;
    }

    const utcWholeSecondMs = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMs;
    if (!Number.isFinite(utcWholeSecondMs)) {
      return this.fail('INVALID_THROUGH', `"${ field }" could not be parsed as a valid timestamp.`, field);
    }

    const parsedDate = new Date(utcWholeSecondMs);
    if (Number.isNaN(parsedDate.getTime())) {
      return this.fail('INVALID_THROUGH', `"${ field }" could not be parsed as a valid timestamp.`, field);
    }

    const prefix = parsedDate.toISOString().slice(0, 19);
    const fractional = rawFrac.length > 3
      ? rawFrac.slice(0, 6).padEnd(6, '0')
      : rawFrac.padEnd(3, '0');
    return { ok: true, value: `${ prefix }.${ fractional }Z` };
  }

  private requireObject(raw: unknown): TelemetryResult<Record<string, unknown>> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return this.fail('INVALID_INPUT', 'Request input must be a JSON object.', null);
    }
    return { ok: true, value: raw as Record<string, unknown> };
  }

  private validateNonEmptyId(
    raw: unknown,
    field: string,
    code: TelemetryValidationErrorCode,
  ): TelemetryResult<string> {
    if (typeof raw !== 'string') {
      return this.fail(code, `"${ field }" must be a non-empty string.`, field);
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return this.fail(code, `"${ field }" must not be empty or whitespace-only.`, field);
    }
    if (trimmed.length > this.limits.maxIdLength) {
      return this.fail(code, `"${ field }" exceeds maximum length of ${ this.limits.maxIdLength } characters.`, field);
    }
    if (TelemetryRequestValidator.CONTROL_CHAR_RE.test(trimmed)) {
      return this.fail(code, `"${ field }" must not contain control characters.`, field);
    }
    return { ok: true, value: trimmed };
  }

  private validateIdArray(raw: unknown, field: string): TelemetryResult<string[]> {
    if (!Array.isArray(raw)) {
      return this.fail('INVALID_IDS', `"${ field }" must be a non-empty array of strings.`, field);
    }
    if (raw.length === 0) {
      return this.fail('INVALID_IDS', `"${ field }" must not be an empty array.`, field);
    }
    if (raw.length > this.limits.maxSeedIds) {
      return this.fail('INVALID_IDS', `"${ field }" may contain at most ${ this.limits.maxSeedIds } entries.`, field);
    }

    const result: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < raw.length; i++) {
      const checked = this.validateNonEmptyId(raw[i], `${ field }[${ i }]`, 'INVALID_IDS');
      if (!checked.ok) return checked;
      if (!seen.has(checked.value)) {
        seen.add(checked.value);
        result.push(checked.value);
      }
    }

    return { ok: true, value: result };
  }

  private validateIntegerRange(
    raw: unknown,
    field: string,
    min: number,
    max: number,
    fallback: number,
    code: TelemetryValidationErrorCode,
  ): TelemetryResult<number> {
    if (raw === undefined) {
      return { ok: true, value: fallback };
    }
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
      return this.fail(code, `"${ field }" must be an integer between ${ min } and ${ max }.`, field);
    }
    if (raw < min || raw > max) {
      return this.fail(code, `"${ field }" must be between ${ min } and ${ max } (received ${ raw }).`, field);
    }
    return { ok: true, value: raw };
  }

  private validateOptionalBoolean(
    raw: unknown,
    field: string,
    fallback: boolean,
  ): TelemetryResult<boolean> {
    if (raw === undefined) {
      return { ok: true, value: fallback };
    }
    if (typeof raw !== 'boolean') {
      return this.fail('INVALID_OPTION', `"${ field }" must be a boolean.`, field);
    }
    return { ok: true, value: raw };
  }

  private validateOutcomesInputs(
    record: Record<string, unknown>,
  ): TelemetryResult<{ readonly outcomes?: unknown; readonly outcomesFile: string | null }> {
    const hasOutcomes = record.outcomes !== undefined;
    const hasFile = record.outcomesFile !== undefined;

    if (hasOutcomes && hasFile) {
      return this.fail(
        'CONFLICTING_OUTCOMES_INPUT',
        'Provide either inline "outcomes" or "outcomesFile", not both.',
        'outcomes',
      );
    }

    if (hasFile) {
      if (typeof record.outcomesFile !== 'string') {
        return this.fail('INVALID_OPTION', '"outcomesFile" must be a non-empty file path string.', 'outcomesFile');
      }
      const trimmed = record.outcomesFile.trim();
      if (trimmed.length === 0) {
        return this.fail('INVALID_OPTION', '"outcomesFile" must not be empty or whitespace-only.', 'outcomesFile');
      }
      if (trimmed.length > 1024 || TelemetryRequestValidator.CONTROL_CHAR_RE.test(trimmed)) {
        return this.fail('INVALID_OPTION', '"outcomesFile" is invalid or exceeds maximum path length.', 'outcomesFile');
      }
      return { ok: true, value: { outcomesFile: trimmed } };
    }

    return {
      ok:    true,
      value: {
        outcomes:     hasOutcomes ? record.outcomes : undefined,
        outcomesFile: null,
      },
    };
  }

  private fail(code: TelemetryValidationErrorCode, message: string, field: string | null): TelemetryResult<never> {
    const error: TelemetryValidationError = { code, message, field };
    return { ok: false, error };
  }
}

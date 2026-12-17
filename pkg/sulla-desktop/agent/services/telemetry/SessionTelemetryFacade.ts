// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FrozenScopeService } from './FrozenScopeService';
import { OutcomeInventoryService } from './OutcomeInventoryService';
import { SessionActionDetailService } from './SessionActionDetailService';
import { SessionCostService } from './SessionCostService';
import { SessionSummaryService } from './SessionSummaryService';
import { SessionTimelineService } from './SessionTimelineService';
import {
  DEFAULT_TELEMETRY_REQUEST_LIMITS,
  TelemetryRequestValidator,
} from './TelemetryRequestValidator';
import { TelemetryScopeResolver } from './TelemetryScopeResolver';
import type {
  NormalizedOutcomeInventory,
  ScopeCreateResult,
  ScopeListResult,
  ScopeShowRequest,
  ScopeShowResult,
  SessionActionDetailReport,
  SessionCostReport,
  SessionSummaryReport,
  SessionTimelineReport,
  TelemetryBoundary,
  TelemetryResult,
  TelemetryValidationError,
} from './TelemetryTypes';
import { TelemetryWalletGuard, TelemetryWalletLeakError } from './TelemetryWalletGuard';
import { TelemetryBundleExportService } from './export/TelemetryBundleExportService';
import type {
  ExportableTelemetryBoundary,
  TelemetryBundleFormat,
  TelemetryExportError,
  TelemetryExportRequest,
  TelemetryExportResult,
  TelemetryExportScopeManifest,
  TelemetryExportSummary,
} from './export/TelemetryExportTypes';

/** Injectable Epic C hook for resolving named frozen telemetry scopes. */
export interface FrozenScopeResolver {
  resolveFrozenScope(scopeName: string): Promise<TelemetryResult<TelemetryBoundary>>;
}

/** Injectable store interface for creating, listing, showing, and resolving frozen scopes. */
export interface FrozenScopeStore extends FrozenScopeResolver {
  createScope(rawInput: unknown): Promise<TelemetryResult<ScopeCreateResult>>;
  listScopes(rawInput?: unknown): Promise<TelemetryResult<ScopeListResult>>;
  showScope(rawInput: string | ScopeShowRequest | unknown): Promise<TelemetryResult<ScopeShowResult>>;
}

/** Injectable exporter interface for writing portable wallet-sealed telemetry bundles. */
export interface TelemetryBundleExporter {
  exportBundle(
    boundary: ExportableTelemetryBoundary,
    request: TelemetryExportRequest,
    scopeManifest?: TelemetryExportScopeManifest | null,
  ): Promise<TelemetryExportResult<TelemetryExportSummary>>;
}

/** Optional Epic C collaborator overrides injected into `SessionTelemetryFacade`. */
export interface SessionTelemetryFacadeOptions {
  readonly frozenScopeService?: FrozenScopeStore;
  readonly bundleExportService?: TelemetryBundleExporter;
}

/** Structured error returned across telemetry read, scope management, and export operations. */
export type TelemetryFacadeError = TelemetryValidationError | TelemetryExportError;

/** Discriminated non-throwing result returned by facade methods that may surface export errors. */
export type TelemetryFacadeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: TelemetryFacadeError };

interface BoundaryResolutionInput {
  readonly scopeName: string | null;
  readonly seedIds: readonly string[];
  readonly through: string | null;
  readonly outcomes?: unknown;
  readonly outcomesFile?: string | null;
}

interface ValidatedExportFacadeRequest {
  readonly scopeName: string | null;
  readonly seedIds: readonly string[];
  readonly through: string | null;
  readonly outcomes?: unknown;
  readonly outcomesFile: string | null;
  readonly outputPath: string;
  readonly bundleFormat: TelemetryBundleFormat;
  readonly includeInputs: boolean;
  readonly includeOutputs: boolean;
  readonly outputLimit?: number;
}

/**
 * Composable telemetry facade wired into `memory/recall_conversations`.
 * Validates inputs, manages immutable frozen scopes, resolves live or frozen
 * boundaries, parses optional outcome inventories, invokes summary/timeline/
 * action/cost/export services, and enforces defense-in-depth crypto-wallet
 * leak checks without throwing unhandled validation/not-found errors.
 */
export class SessionTelemetryFacade {
  private static readonly CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

  private static readonly GENERIC_NOT_FOUND_ERROR: TelemetryValidationError = Object.freeze({
    code:    'NOT_FOUND',
    message: 'No matching session or job was found.',
    field:   null,
  });

  private static readonly ACTION_NOT_FOUND_ERROR: TelemetryValidationError = Object.freeze({
    code:    'NOT_FOUND',
    message: 'No matching action was found.',
    field:   'actionId',
  });

  private static readonly SCOPE_NOT_FOUND_ERROR: TelemetryValidationError = Object.freeze({
    code:    'NOT_FOUND',
    message: 'Named frozen scope was not found.',
    field:   'scope',
  });

  private static readonly FROZEN_SCOPE_NOT_FOUND_ERROR: TelemetryValidationError = Object.freeze({
    code:    'NOT_FOUND',
    message: 'Named frozen scope was not found (no frozen scope store is configured).',
    field:   'scope',
  });

  private readonly frozenScopeService: FrozenScopeStore;
  private readonly frozenScopeResolver: FrozenScopeResolver | null;
  private readonly bundleExportService: TelemetryBundleExporter;

  constructor(
    private readonly validator: TelemetryRequestValidator = new TelemetryRequestValidator(),
    private readonly outcomeInventory: OutcomeInventoryService = new OutcomeInventoryService(),
    private readonly scopeResolver: TelemetryScopeResolver = new TelemetryScopeResolver(),
    private readonly costService: SessionCostService = new SessionCostService(),
    private readonly summaryService: SessionSummaryService = new SessionSummaryService(
      undefined,
      undefined,
      undefined,
      costService,
    ),
    private readonly timelineService: SessionTimelineService = new SessionTimelineService(),
    private readonly actionDetailService: SessionActionDetailService = new SessionActionDetailService(),
    private readonly walletGuard: TelemetryWalletGuard = new TelemetryWalletGuard(),
    frozenScopeResolver?: FrozenScopeResolver | null,
    options: SessionTelemetryFacadeOptions = {},
  ) {
    const resolvedFrozenScopeService = options.frozenScopeService
      ?? (this.isFrozenScopeStore(frozenScopeResolver)
        ? frozenScopeResolver
        : new FrozenScopeService(
          undefined,
          undefined,
          this.scopeResolver,
          undefined,
          this.walletGuard,
          this.outcomeInventory,
          this.validator,
        ));
    this.frozenScopeService = resolvedFrozenScopeService;
    this.frozenScopeResolver = frozenScopeResolver === undefined
      ? resolvedFrozenScopeService
      : frozenScopeResolver;
    this.bundleExportService = options.bundleExportService ?? new TelemetryBundleExportService(
      this.summaryService,
      this.costService,
      this.timelineService,
      undefined,
      undefined,
      undefined,
      this.walletGuard,
    );
  }

  /** Validates input, resolves the boundary, and builds a bounded session summary report. */
  async getSummary(rawInput: unknown): Promise<TelemetryResult<SessionSummaryReport>> {
    const validated = this.validator.validateSummary(rawInput);
    if (!validated.ok) return validated;
    const req = validated.value;

    try {
      const boundaryResult = await this.resolveRequiredBoundary({
        scopeName:    req.scopeName,
        seedIds:      req.seedIds,
        through:      req.through,
        outcomes:     req.outcomes,
        outcomesFile: req.outcomesFile,
      }, true);
      if (!boundaryResult.ok) return boundaryResult;

      const report = await this.summaryService.buildSummary(boundaryResult.value, {
        includeCost:        req.includeCost,
        includeDiagnostics: req.includeDiagnostics,
      });

      this.walletGuard.assertNoWalletLeak(report, undefined, 'session summary');
      return { ok: true, value: report };
    } catch (error) {
      if (error instanceof TelemetryWalletLeakError) {
        return { ok: false, error: SessionTelemetryFacade.GENERIC_NOT_FOUND_ERROR };
      }
      throw error;
    }
  }

  /** Validates input, resolves the boundary, and reads one paginated timeline page. */
  async getTimeline(rawInput: unknown): Promise<TelemetryResult<SessionTimelineReport>> {
    const validated = this.validator.validateTimeline(rawInput);
    if (!validated.ok) return validated;
    const req = validated.value;

    try {
      const boundaryResult = await this.resolveRequiredBoundary({
        scopeName: req.scopeName,
        seedIds:   req.seedIds,
        through:   req.through,
      }, false);
      if (!boundaryResult.ok) return boundaryResult;

      const report = await this.timelineService.readTimeline(boundaryResult.value, {
        limit:          req.limit,
        afterCursor:    req.afterCursor,
        includeInputs:  req.includeInputs,
        includeOutputs: req.includeOutputs,
        outputLimit:    req.outputLimit,
      });

      this.walletGuard.assertNoWalletLeak(report, undefined, 'session timeline');
      return { ok: true, value: report };
    } catch (error) {
      if (error instanceof TelemetryWalletLeakError) {
        return { ok: false, error: SessionTelemetryFacade.GENERIC_NOT_FOUND_ERROR };
      }
      throw error;
    }
  }

  /** Validates input, resolves any optional boundary, and inspects one action by `actionId`. */
  async getActionDetail(rawInput: unknown): Promise<TelemetryResult<SessionActionDetailReport>> {
    const validated = this.validator.validateAction(rawInput);
    if (!validated.ok) return validated;
    const req = validated.value;

    try {
      let boundary: TelemetryBoundary | null = null;
      if (req.scopeName !== null) {
        const frozen = await this.resolveFrozenScope(req.scopeName);
        if (!frozen.ok) return frozen;
        boundary = frozen.value;
      } else if (req.seedIds.length > 0) {
        const live = await this.scopeResolver.resolveLive({
          seedIds: req.seedIds,
          through: req.through,
        });
        if (!live.ok) return live;
        boundary = live.value;
      }

      const detail = await this.actionDetailService.getActionDetail(req, boundary);
      if (!detail.ok) return detail;

      this.walletGuard.assertNoWalletLeak(detail.value, undefined, 'session action detail');
      return detail;
    } catch (error) {
      if (error instanceof TelemetryWalletLeakError) {
        return { ok: false, error: SessionTelemetryFacade.ACTION_NOT_FOUND_ERROR };
      }
      throw error;
    }
  }

  /** Validates input, resolves the boundary and optional outcome inventory, and builds a cost report. */
  async getCostReport(rawInput: unknown): Promise<TelemetryResult<SessionCostReport>> {
    const validated = this.validator.validateCost(rawInput);
    if (!validated.ok) return validated;
    const req = validated.value;

    try {
      const boundaryResult = await this.resolveRequiredBoundary({
        scopeName:    req.scopeName,
        seedIds:      req.seedIds,
        through:      req.through,
        outcomes:     req.outcomes,
        outcomesFile: req.outcomesFile,
      }, true);
      if (!boundaryResult.ok) return boundaryResult;

      const report = await this.costService.readCost(boundaryResult.value);

      this.walletGuard.assertNoWalletLeak(report, undefined, 'session cost');
      return { ok: true, value: report };
    } catch (error) {
      if (error instanceof TelemetryWalletLeakError) {
        return { ok: false, error: SessionTelemetryFacade.GENERIC_NOT_FOUND_ERROR };
      }
      throw error;
    }
  }

  /** Validates input and creates an immutable named frozen telemetry scope. */
  async createScope(rawInput: unknown): Promise<TelemetryResult<ScopeCreateResult>> {
    const validated = this.validator.validateScopeCreate(rawInput);
    if (!validated.ok) return validated;
    const req = validated.value;

    const createPayload: Record<string, unknown> = {
      scope: req.scopeName,
    };
    if (req.id !== null) createPayload.id = req.id;
    if (req.ids.length > 0) createPayload.ids = req.ids;
    if (req.conversationId !== null) createPayload.conversationId = req.conversationId;
    if (req.jobId !== null) createPayload.jobId = req.jobId;
    if (req.through !== null) createPayload.through = req.through;
    if (req.outcomes !== undefined) createPayload.outcomes = req.outcomes;
    if (req.outcomesFile !== null) createPayload.outcomesFile = req.outcomesFile;

    try {
      const result = await this.frozenScopeService.createScope(createPayload);
      if (!result.ok) return result;

      this.walletGuard.assertNoWalletLeak(result.value, undefined, 'frozen scope create');
      return result;
    } catch (error) {
      if (error instanceof TelemetryWalletLeakError) {
        return { ok: false, error: SessionTelemetryFacade.GENERIC_NOT_FOUND_ERROR };
      }
      throw error;
    }
  }

  /** Validates pagination options and lists immutable frozen telemetry scopes. */
  async listScopes(rawInput: unknown = {}): Promise<TelemetryResult<ScopeListResult>> {
    const validated = this.validator.validateScopeList(rawInput);
    if (!validated.ok) return validated;

    try {
      const result = await this.frozenScopeService.listScopes(validated.value);
      if (!result.ok) return result;

      this.walletGuard.assertNoWalletLeak(result.value, undefined, 'frozen scope list');
      return result;
    } catch (error) {
      if (error instanceof TelemetryWalletLeakError) {
        return { ok: false, error: SessionTelemetryFacade.GENERIC_NOT_FOUND_ERROR };
      }
      throw error;
    }
  }

  /** Validates input and retrieves the immutable manifest for a single named frozen scope. */
  async showScope(rawInput: unknown): Promise<TelemetryResult<ScopeShowResult>> {
    const validated = this.validator.validateScopeShow(rawInput);
    if (!validated.ok) return validated;

    try {
      const result = await this.frozenScopeService.showScope(validated.value);
      if (!result.ok) return result;

      this.walletGuard.assertNoWalletLeak(result.value, undefined, 'frozen scope show');
      return result;
    } catch (error) {
      if (error instanceof TelemetryWalletLeakError) {
        return { ok: false, error: SessionTelemetryFacade.SCOPE_NOT_FOUND_ERROR };
      }
      throw error;
    }
  }

  /**
   * Validates export options and A4 scope selector exclusivity, resolves the
   * live or frozen boundary (plus `scopeManifest` when `scope` is set), and
   * writes a portable wallet-sealed bundle via `TelemetryBundleExportService`.
   */
  async exportBundle(rawInput: unknown): Promise<TelemetryFacadeResult<TelemetryExportSummary>> {
    const validated = this.validateExportRequest(rawInput);
    if (!validated.ok) return validated;
    const req = validated.value;

    try {
      const boundaryResult = await this.resolveRequiredBoundary({
        scopeName:    req.scopeName,
        seedIds:      req.seedIds,
        through:      req.through,
        outcomes:     req.outcomes,
        outcomesFile: req.outcomesFile,
      }, true);
      if (!boundaryResult.ok) return boundaryResult;

      let scopeManifest: TelemetryExportScopeManifest | null = null;
      if (req.scopeName !== null && this.isFrozenScopeStore(this.frozenScopeResolver)) {
        const shown = await this.frozenScopeResolver.showScope({ scopeName: req.scopeName });
        if (!shown.ok) return shown;
        scopeManifest = shown.value.scope as unknown as TelemetryExportScopeManifest;
      }

      const exportRequest: TelemetryExportRequest = {
        outputPath:     req.outputPath,
        format:         req.bundleFormat,
        includeInputs:  req.includeInputs,
        includeOutputs: req.includeOutputs,
        ...(req.outputLimit !== undefined ? { outputLimit: req.outputLimit } : {}),
      };

      const exported = await this.bundleExportService.exportBundle(
        boundaryResult.value,
        exportRequest,
        scopeManifest,
      );
      if (!exported.ok) {
        return { ok: false, error: exported.error };
      }

      this.walletGuard.assertNoWalletLeak(exported.data, undefined, 'session export');
      return { ok: true, value: exported.data };
    } catch (error) {
      if (error instanceof TelemetryWalletLeakError) {
        return { ok: false, error: SessionTelemetryFacade.GENERIC_NOT_FOUND_ERROR };
      }
      throw error;
    }
  }

  private validateExportRequest(rawInput: unknown): TelemetryFacadeResult<ValidatedExportFacadeRequest> {
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      return {
        ok:    false,
        error: {
          code:    'INVALID_INPUT',
          message: 'Request input must be a JSON object.',
          field:   null,
        },
      };
    }

    const record = rawInput as Record<string, unknown>;
    const selector = this.validator.validateScopeSelector(record, true);
    if (!selector.ok) return selector;

    if (typeof record.outputPath !== 'string' || record.outputPath.trim().length === 0) {
      return {
        ok:    false,
        error: {
          code:    'EXPORT_PATH_INVALID',
          message: '"outputPath" must be a non-empty file path string.',
          field:   'outputPath',
        },
      };
    }

    let bundleFormat: TelemetryBundleFormat = 'json';
    if (record.bundleFormat !== undefined) {
      if (record.bundleFormat !== 'json' && record.bundleFormat !== 'ndjson') {
        return {
          ok:    false,
          error: {
            code:    'INVALID_OPTION',
            message: '"bundleFormat" must be "json" or "ndjson".',
            field:   'bundleFormat',
          },
        };
      }
      bundleFormat = record.bundleFormat;
    }

    if (record.includeInputs !== undefined && typeof record.includeInputs !== 'boolean') {
      return {
        ok:    false,
        error: {
          code:    'INVALID_OPTION',
          message: '"includeInputs" must be a boolean.',
          field:   'includeInputs',
        },
      };
    }

    if (record.includeOutputs !== undefined && typeof record.includeOutputs !== 'boolean') {
      return {
        ok:    false,
        error: {
          code:    'INVALID_OPTION',
          message: '"includeOutputs" must be a boolean.',
          field:   'includeOutputs',
        },
      };
    }

    let outputLimit: number | undefined;
    if (record.outputLimit !== undefined) {
      const maxOutputLimit = DEFAULT_TELEMETRY_REQUEST_LIMITS.maxOutputLimit;
      if (
        typeof record.outputLimit !== 'number'
        || !Number.isFinite(record.outputLimit)
        || !Number.isInteger(record.outputLimit)
        || record.outputLimit < 1
        || record.outputLimit > maxOutputLimit
      ) {
        return {
          ok:    false,
          error: {
            code:    'INVALID_OUTPUT_LIMIT',
            message: `"outputLimit" must be an integer between 1 and ${ maxOutputLimit }.`,
            field:   'outputLimit',
          },
        };
      }
      outputLimit = record.outputLimit;
    }

    const hasOutcomes = record.outcomes !== undefined;
    const hasOutcomesFile = record.outcomesFile !== undefined;
    if (hasOutcomes && hasOutcomesFile) {
      return {
        ok:    false,
        error: {
          code:    'CONFLICTING_OUTCOMES_INPUT',
          message: 'Provide either inline "outcomes" or "outcomesFile", not both.',
          field:   'outcomes',
        },
      };
    }

    let outcomesFile: string | null = null;
    if (hasOutcomesFile) {
      if (typeof record.outcomesFile !== 'string') {
        return {
          ok:    false,
          error: {
            code:    'INVALID_OPTION',
            message: '"outcomesFile" must be a non-empty file path string.',
            field:   'outcomesFile',
          },
        };
      }
      const trimmed = record.outcomesFile.trim();
      if (trimmed.length === 0) {
        return {
          ok:    false,
          error: {
            code:    'INVALID_OPTION',
            message: '"outcomesFile" must not be empty or whitespace-only.',
            field:   'outcomesFile',
          },
        };
      }
      if (trimmed.length > 1024 || SessionTelemetryFacade.CONTROL_CHAR_RE.test(trimmed)) {
        return {
          ok:    false,
          error: {
            code:    'INVALID_OPTION',
            message: '"outcomesFile" is invalid or exceeds maximum path length.',
            field:   'outcomesFile',
          },
        };
      }
      outcomesFile = trimmed;
    }

    return {
      ok:    true,
      value: {
        scopeName:      selector.value.scopeName,
        seedIds:        selector.value.seedIds,
        through:        selector.value.through,
        outcomes:       hasOutcomes ? record.outcomes : undefined,
        outcomesFile,
        outputPath:     record.outputPath,
        bundleFormat,
        includeInputs:  record.includeInputs ?? false,
        includeOutputs: record.includeOutputs ?? false,
        outputLimit,
      },
    };
  }

  private async resolveRequiredBoundary(
    input: BoundaryResolutionInput,
    allowOutcomes: boolean,
  ): Promise<TelemetryResult<TelemetryBoundary>> {
    if (input.scopeName !== null) {
      return this.resolveFrozenScope(input.scopeName);
    }

    let parsedOutcomes: NormalizedOutcomeInventory | null = null;
    if (allowOutcomes && (input.outcomes !== undefined || (input.outcomesFile !== undefined && input.outcomesFile !== null))) {
      const loaded = await this.outcomeInventory.load({
        scope:        input.scopeName,
        outcomes:     input.outcomes,
        outcomesFile: input.outcomesFile ?? null,
      });
      if (!loaded.ok) return loaded;
      parsedOutcomes = loaded.value;
    }

    return this.scopeResolver.resolveLive({
      seedIds:          input.seedIds,
      through:          input.through,
      outcomeInventory: parsedOutcomes,
    });
  }

  private async resolveFrozenScope(scopeName: string): Promise<TelemetryResult<TelemetryBoundary>> {
    if (!this.frozenScopeResolver) {
      return { ok: false, error: SessionTelemetryFacade.FROZEN_SCOPE_NOT_FOUND_ERROR };
    }
    return this.frozenScopeResolver.resolveFrozenScope(scopeName);
  }

  private isFrozenScopeStore(candidate: FrozenScopeResolver | null | undefined): candidate is FrozenScopeStore {
    if (!candidate || typeof candidate !== 'object') return false;
    const store = candidate as Partial<FrozenScopeStore>;
    return typeof store.createScope === 'function'
      && typeof store.listScopes === 'function'
      && typeof store.showScope === 'function'
      && typeof store.resolveFrozenScope === 'function';
  }
}

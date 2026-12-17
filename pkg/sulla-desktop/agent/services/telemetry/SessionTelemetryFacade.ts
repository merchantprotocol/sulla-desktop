// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { OutcomeInventoryService } from './OutcomeInventoryService';
import { SessionActionDetailService } from './SessionActionDetailService';
import { SessionCostService } from './SessionCostService';
import { SessionSummaryService } from './SessionSummaryService';
import { SessionTimelineService } from './SessionTimelineService';
import { TelemetryRequestValidator } from './TelemetryRequestValidator';
import { TelemetryScopeResolver } from './TelemetryScopeResolver';
import type {
  NormalizedOutcomeInventory,
  SessionActionDetailReport,
  SessionCostReport,
  SessionSummaryReport,
  SessionTimelineReport,
  TelemetryBoundary,
  TelemetryResult,
  TelemetryValidationError,
} from './TelemetryTypes';
import { TelemetryWalletGuard, TelemetryWalletLeakError } from './TelemetryWalletGuard';

/** Injectable Epic C hook for resolving named frozen telemetry scopes. */
export interface FrozenScopeResolver {
  resolveFrozenScope(scopeName: string): Promise<TelemetryResult<TelemetryBoundary>>;
}

interface BoundaryResolutionInput {
  readonly scopeName: string | null;
  readonly seedIds: readonly string[];
  readonly through: string | null;
  readonly outcomes?: unknown;
  readonly outcomesFile?: string | null;
}

/**
 * Composable read-only telemetry facade wired into `memory/recall_conversations`
 * (and ready for Epic C frozen scopes). Validates inputs, resolves live or
 * frozen boundaries, parses optional outcome inventories, invokes the underlying
 * summary/timeline/action/cost services, and enforces defense-in-depth
 * crypto-wallet leak checks without throwing unhandled validation/not-found
 * errors.
 */
export class SessionTelemetryFacade {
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

  private static readonly FROZEN_SCOPE_NOT_FOUND_ERROR: TelemetryValidationError = Object.freeze({
    code:    'NOT_FOUND',
    message: 'Named frozen scope was not found (no frozen scope store is configured).',
    field:   'scope',
  });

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
    private readonly frozenScopeResolver: FrozenScopeResolver | null = null,
  ) {}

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
}

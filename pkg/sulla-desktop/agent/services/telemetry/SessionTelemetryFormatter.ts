// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  FrozenScopeManifest,
  FrozenScopeSummaryItem,
  NormalizedOutcomeInventory,
  ScopeCreateResult,
  ScopeListResult,
  ScopeShowResult,
  SessionActionDetailReport,
  SessionCostReport,
  SessionSummaryReport,
  SessionTimelineEntry,
  SessionTimelineReport,
  TelemetryCoverage,
  TelemetryDiagnosticObservation,
  TelemetryOutcomeState,
  TelemetryResult,
  Utf8TruncationResult,
} from './TelemetryTypes';
import type { TelemetryExportSummary } from './export/TelemetryExportTypes';

/** Supported output formats for `memory/recall_conversations` telemetry actions. */
export type TelemetryOutputFormat = 'json' | 'text';

/** Telemetry actions exposed through `memory/recall_conversations`. */
export type TelemetryActionKind =
  | 'summary'
  | 'timeline'
  | 'action'
  | 'cost'
  | 'scope_create'
  | 'scope_list'
  | 'scope_show'
  | 'export';

/** Structured telemetry error shape accepted by `formatError` (validation and export errors). */
export interface TelemetryFormattableError {
  readonly code: string;
  readonly message: string;
  readonly field: string | null;
}

/**
 * Formats session telemetry reports and structured validation errors in either
 * deterministic JSON (default) or compact plain text. Never dumps raw prompts
 * and preserves `nextAfter`, `actionId`, pricing provenance, unpriced coverage,
 * explicit `no result recorded` / truncation markers, and advisory diagnostic
 * observation labels.
 */
export class SessionTelemetryFormatter {
  private static readonly DIAGNOSTIC_PREFIX = 'Diagnostic observation (not an accepted finding)';

  /** Validates the optional `format` option (`json` default, or `text`). */
  resolveFormat(raw: unknown): TelemetryResult<TelemetryOutputFormat> {
    if (raw === undefined) {
      return { ok: true, value: 'json' };
    }
    if (raw === 'json' || raw === 'text') {
      return { ok: true, value: raw };
    }
    return {
      ok:    false,
      error: {
        code:    'INVALID_OPTION',
        message: '"format" must be "json" or "text".',
        field:   'format',
      },
    };
  }

  /** Formats a structured telemetry validation or export error in `json` or `text`. */
  formatError(error: TelemetryFormattableError, format: TelemetryOutputFormat = 'json'): string {
    if (format === 'text') {
      const fieldSuffix = error.field ? ` (${ error.field })` : '';
      return `Error [${ error.code }]${ fieldSuffix }: ${ error.message }`;
    }

    return JSON.stringify({
      ok:    false,
      error: {
        code:    error.code,
        message: error.message,
        field:   error.field,
      },
    }, null, 2);
  }

  /** Formats a `SessionSummaryReport` in `json` or compact `text`. */
  formatSummary(report: SessionSummaryReport, format: TelemetryOutputFormat = 'json'): string {
    if (format === 'json') {
      return JSON.stringify({ ok: true, action: 'summary' as TelemetryActionKind, ...report }, null, 2);
    }

    const lines: string[] = [
      `Session Summary (${ report.boundaryKind }${ report.scopeName ? ` · scope=${ report.scopeName }` : '' })`,
      `Through: ${ report.through }`,
      `Observed: ${ report.observedStartAt ?? 'none' } -> ${ report.observedEndAt ?? 'none' }`,
      `Scope: ${ report.resolvedThreadCount } thread(s), ${ report.resolvedJobCount } job(s) · seeds=${ report.seedIds.join(', ') || '(none)' }`,
      `Counts: toolCalls=${ report.counts.toolCalls } (worked=${ report.counts.worked }, failed=${ report.counts.failed }, no result recorded=${ report.counts.noResultRecorded }, result not stored=${ report.counts.resultNotStored }), messages=${ report.counts.messages }, lifecycleEvents=${ report.counts.lifecycleEvents }`,
    ];

    if (report.treeNodes.length > 0) {
      lines.push('', `Tree (${ report.treeNodes.length }):`);
      for (const node of report.treeNodes) {
        const indent = '  '.repeat(Math.min(Math.max(0, node.depth), 8));
        const parts = [node.threadId];
        if (node.agentId) parts.push(`agent=${ node.agentId }`);
        if (node.jobId) parts.push(`job=${ node.jobId }`);
        if (node.status) parts.push(`status=${ node.status }`);
        if (node.label) parts.push(`"${ node.label }"`);
        lines.push(`${ indent }- ${ parts.join(' · ') }`);
      }
    }

    if (report.topTools.length > 0) {
      lines.push('', `Top Tools (${ report.topTools.length }):`);
      for (const tool of report.topTools) {
        lines.push(
          `- ${ tool.toolName }: total=${ tool.totalCalls } (worked=${ tool.workedCount }, failed=${ tool.failedCount }, no result recorded=${ tool.noResultCount }, result not stored=${ tool.resultNotStoredCount })`,
        );
      }
    }

    if (report.diagnostics.length > 0) {
      lines.push('', `Diagnostics (${ report.diagnostics.length } — advisory only):`);
      for (const diag of report.diagnostics) {
        lines.push(this.formatDiagnosticLine(diag));
      }
    }

    if (report.cost) {
      lines.push('', 'Cost Summary:', ...this.formatCostOverviewLines(report.cost));
    }

    if (report.outcomeInventory) {
      lines.push('', this.formatOutcomeInventoryLine(report.outcomeInventory));
    }

    lines.push('', ...this.formatCoverageLines(report.coverage));
    return lines.join('\n');
  }

  /** Formats a `SessionTimelineReport` in `json` or compact `text`. */
  formatTimeline(report: SessionTimelineReport, format: TelemetryOutputFormat = 'json'): string {
    if (format === 'json') {
      return JSON.stringify({ ok: true, action: 'timeline' as TelemetryActionKind, ...report }, null, 2);
    }

    const lines: string[] = [
      `Session Timeline (${ report.boundaryKind }${ report.scopeName ? ` · scope=${ report.scopeName }` : '' })`,
      `Through: ${ report.through }`,
      `Page: ${ report.entries.length } entr${ report.entries.length === 1 ? 'y' : 'ies'} (limit=${ report.limit }, hasMore=${ report.hasMore })`,
      `nextAfter: ${ report.nextAfter ?? 'null' }`,
    ];

    if (report.entries.length === 0) {
      lines.push('', '(no timeline entries in this page)');
    } else {
      lines.push('');
      report.entries.forEach((entry, index) => {
        if (index > 0) lines.push('');
        lines.push(...this.formatTimelineEntryLines(entry, index + 1));
      });
    }

    lines.push('', ...this.formatCoverageLines(report.coverage));
    return lines.join('\n');
  }

  /** Formats a `SessionActionDetailReport` in `json` or compact `text`. */
  formatActionDetail(report: SessionActionDetailReport, format: TelemetryOutputFormat = 'json'): string {
    if (format === 'json') {
      return JSON.stringify({ ok: true, action: 'action' as TelemetryActionKind, ...report }, null, 2);
    }

    const headParts = [
      `when=${ report.at ?? 'unknown' }`,
      `source=${ report.source }`,
      `kind=${ report.kind }`,
    ];
    if (report.toolName) headParts.push(`tool=${ report.toolName }`);
    if (report.outcome) headParts.push(`outcome=${ this.formatOutcomeLabel(report.outcome) }`);

    const whereParts = [`thread=${ report.canonicalThreadId }`];
    if (report.threadId !== report.canonicalThreadId) whereParts.push(`rawThread=${ report.threadId }`);
    if (report.agentId) whereParts.push(`agent=${ report.agentId }`);
    if (report.jobId) whereParts.push(`job=${ report.jobId }`);
    if (report.provider) whereParts.push(`provider=${ report.provider }`);
    if (report.callId) whereParts.push(`callId=${ report.callId }`);

    const lines: string[] = [
      'Action Detail',
      `actionId: ${ report.actionId }`,
      `Meta: ${ headParts.join(' · ') }`,
      `Where: ${ whereParts.join(' · ') }`,
      `Limits: outputLimit=${ report.outputLimit } bytes`,
    ];

    if (report.summary) lines.push(`Summary: ${ report.summary }`);
    if (report.error) lines.push(`Error: ${ report.error }`);

    if (report.args) {
      lines.push('', ...this.formatTruncatedBlock('Args', report.args));
    }

    if (report.result) {
      lines.push('', ...this.formatTruncatedBlock('Result', report.result));
    } else if (report.outcome === 'no_result_recorded') {
      lines.push('', 'Result: no result recorded');
    } else if (report.outcome === 'result_not_stored') {
      lines.push('', 'Result: result not stored (omitted by transcript storage truncation)');
    }

    if (report.rawPayload) {
      lines.push('', ...this.formatTruncatedBlock('Raw Payload', report.rawPayload));
    }

    lines.push('', ...this.formatCoverageLines(report.coverage));
    return lines.join('\n');
  }

  /** Formats a `SessionCostReport` in `json` or compact `text`. */
  formatCostReport(report: SessionCostReport, format: TelemetryOutputFormat = 'json'): string {
    if (format === 'json') {
      return JSON.stringify({ ok: true, action: 'cost' as TelemetryActionKind, ...report }, null, 2);
    }

    const lines: string[] = [
      `Session Cost Report (${ report.boundaryKind }${ report.scopeName ? ` · scope=${ report.scopeName }` : '' })`,
      `Through: ${ report.through }`,
      ...this.formatCostOverviewLines(report),
    ];

    if (report.byModel.length > 0) {
      lines.push('', `By Model (${ report.byModel.length }):`);
      for (const bucket of report.byModel) {
        const modelLabel = bucket.provider && bucket.model
          ? `${ bucket.provider }/${ bucket.model }`
          : (bucket.model ?? bucket.key);
        const tierSuffix = bucket.pricingTier ? ` · tier=${ bucket.pricingTier }` : '';
        const ruleSuffix = bucket.pricingRuleId ? ` · rule=${ bucket.pricingRuleId }` : '';
        const unpricedTokensSuffix = typeof bucket.unpricedTokens === 'number' && bucket.unpricedTokens > 0
          ? ` · unpricedTokens=${ bucket.unpricedTokens }`
          : '';
        lines.push(
          `- ${ modelLabel }: ${ this.formatUsd(bucket.costUsd) } · tokens=${ bucket.tokens.totalTokens } · calls=${ bucket.callCount } (unpriced=${ bucket.unpricedCalls })${ unpricedTokensSuffix }${ tierSuffix }${ ruleSuffix }`,
        );
      }
    }

    if (report.byProvider.length > 0) {
      lines.push('', `By Provider (${ report.byProvider.length }):`);
      for (const bucket of report.byProvider) {
        lines.push(
          `- ${ bucket.provider ?? bucket.key }: ${ this.formatUsd(bucket.costUsd) } · tokens=${ bucket.tokens.totalTokens } · calls=${ bucket.callCount } (unpriced=${ bucket.unpricedCalls })`,
        );
      }
    }

    if (report.contributors.length > 0) {
      lines.push('', `Contributors (${ report.contributors.length }):`);
      for (const row of report.contributors) {
        const parts = [row.canonicalThreadId];
        if (row.agentId) parts.push(`agent=${ row.agentId }`);
        if (row.jobId) parts.push(`job=${ row.jobId }`);
        if (row.model) parts.push(`model=${ row.model }`);
        if (row.label) parts.push(`"${ row.label }"`);
        lines.push(
          `- ${ parts.join(' · ') }: ${ this.formatUsd(row.costUsd) } · tokens=${ row.tokens.totalTokens } (priced=${ row.pricedCalls }, unpriced=${ row.unpricedCalls })`,
        );
      }
    }

    lines.push('', ...this.formatCoverageLines(report.coverage));
    return lines.join('\n');
  }

  /** Formats a `ScopeCreateResult` in `json` or compact `text`. */
  formatScopeCreate(result: ScopeCreateResult, format: TelemetryOutputFormat = 'json'): string {
    if (format === 'json') {
      return JSON.stringify({ ok: true, action: 'scope_create' as TelemetryActionKind, ...result }, null, 2);
    }

    const lines: string[] = [
      `Frozen Scope Created: ${ result.scope.scopeName } (schemaVersion=${ result.scope.schemaVersion })`,
      ...this.formatScopeManifestLines(result.scope),
    ];
    return lines.join('\n');
  }

  /** Formats a `ScopeListResult` in `json` or compact `text`. */
  formatScopeList(result: ScopeListResult, format: TelemetryOutputFormat = 'json'): string {
    if (format === 'json') {
      return JSON.stringify({ ok: true, action: 'scope_list' as TelemetryActionKind, ...result }, null, 2);
    }

    const lines: string[] = [
      `Frozen Scopes (${ result.scopes.length } of ${ result.totalCount }, limit=${ result.limit }, offset=${ result.offset }, hasMore=${ result.hasMore })`,
    ];

    if (result.scopes.length === 0) {
      lines.push('', '(no frozen scopes found)');
      return lines.join('\n');
    }

    lines.push('');
    result.scopes.forEach((item, index) => {
      if (index > 0) lines.push('');
      lines.push(...this.formatScopeSummaryLines(item));
    });
    return lines.join('\n');
  }

  /** Formats a `ScopeShowResult` in `json` or compact `text`. */
  formatScopeShow(result: ScopeShowResult, format: TelemetryOutputFormat = 'json'): string {
    if (format === 'json') {
      return JSON.stringify({ ok: true, action: 'scope_show' as TelemetryActionKind, ...result }, null, 2);
    }

    const lines: string[] = [
      `Frozen Scope: ${ result.scope.scopeName } (schemaVersion=${ result.scope.schemaVersion })`,
      ...this.formatScopeManifestLines(result.scope),
    ];
    return lines.join('\n');
  }

  /** Formats a `TelemetryExportSummary` in `json` or compact `text`. */
  formatExport(summary: TelemetryExportSummary, format: TelemetryOutputFormat = 'json'): string {
    if (format === 'json') {
      return JSON.stringify({ ok: true, action: 'export' as TelemetryActionKind, ...summary }, null, 2);
    }

    const lines: string[] = [
      `Telemetry Bundle Exported (${ summary.boundaryKind }${ summary.scopeName ? ` · scope=${ summary.scopeName }` : '' })`,
      `Output Path: ${ summary.outputPath }`,
      `Format: ${ summary.format } (schemaVersion=${ summary.schemaVersion })`,
      `Bytes Written: ${ summary.bytesWritten }`,
      `Content Digest: ${ summary.contentDigest }`,
      `Through: ${ summary.through }`,
      `Counts: threads=${ summary.counts.threads }, jobs=${ summary.counts.jobs }, timelineEntries=${ summary.counts.timelineEntries }, transcriptEntries=${ summary.counts.transcriptEntries }, chatEntries=${ summary.counts.chatEntries }`,
      '',
      ...this.formatCoverageLines(summary.coverage),
    ];
    return lines.join('\n');
  }

  private formatScopeManifestLines(scope: FrozenScopeManifest): string[] {
    const lines: string[] = [
      `Created At: ${ scope.createdAt }`,
      `Through: ${ scope.through } (transcriptId=${ scope.throughTranscriptId }, chatSeq=${ scope.throughChatSeq })`,
      `Manifest Digest: ${ scope.manifestDigest }`,
      `Scope: ${ scope.resolvedThreadIds.length } thread(s), ${ scope.resolvedJobIds.length } job(s) · seeds=${ scope.seedIds.join(', ') || '(none)' }`,
      `Pricing Snapshot: version=${ scope.pricingContext.version } · hash=${ scope.pricingContext.hash } · refTime=${ scope.pricingContext.referenceTime }`,
    ];

    if (scope.outcomeInventory) {
      const sourceHash = scope.outcomeSourceHash ?? scope.outcomeInventory.sourceHash;
      lines.push(`${ this.formatOutcomeInventoryLine(scope.outcomeInventory) } · outcomeSourceHash=${ sourceHash }`);
    } else if (scope.outcomeSourceHash) {
      lines.push(`Outcomes: outcomeSourceHash=${ scope.outcomeSourceHash }`);
    } else {
      lines.push('Outcomes: none');
    }

    if (scope.frozenSettingsFallbackCount > 0) {
      lines.push(`Frozen Settings Fallback Rows: ${ scope.frozenSettingsFallbackCount }`);
    }

    if (scope.treeNodes.length > 0) {
      lines.push('', `Tree (${ scope.treeNodes.length }):`);
      for (const node of scope.treeNodes) {
        const indent = '  '.repeat(Math.min(Math.max(0, node.depth), 8));
        const parts = [node.threadId];
        if (node.agentId) parts.push(`agent=${ node.agentId }`);
        if (node.jobId) parts.push(`job=${ node.jobId }`);
        if (node.status) parts.push(`status=${ node.status }`);
        if (node.label) parts.push(`"${ node.label }"`);
        lines.push(`${ indent }- ${ parts.join(' · ') }`);
      }
    }

    lines.push('', ...this.formatCoverageLines(scope.coverage));
    return lines;
  }

  private formatScopeSummaryLines(item: FrozenScopeSummaryItem): string[] {
    const outcomesLabel = item.hasOutcomes
      ? (item.outcomeSourceHash ? `sourceHash=${ item.outcomeSourceHash }` : 'present')
      : 'none';
    return [
      `- ${ item.scopeName } (schemaVersion=${ item.schemaVersion }) · createdAt=${ item.createdAt }`,
      `  through: ${ item.through } (transcriptId=${ item.throughTranscriptId }, chatSeq=${ item.throughChatSeq })`,
      `  counts: seeds=${ item.seedCount }, threads=${ item.threadCount }, jobs=${ item.jobCount }`,
      `  pricing: version=${ item.pricingCatalogVersion } · hash=${ item.pricingCatalogHash } · outcomes=${ outcomesLabel }`,
      `  manifestDigest: ${ item.manifestDigest }`,
    ];
  }

  private formatCostOverviewLines(report: SessionCostReport): string[] {
    const provenanceParts = [`refTime=${ report.pricingReferenceTime }`];
    if (report.pricingCatalogVersion) provenanceParts.push(`catalogVersion=${ report.pricingCatalogVersion }`);
    if (report.pricingCatalogHash) provenanceParts.push(`catalogHash=${ report.pricingCatalogHash }`);

    const lines: string[] = [
      `Pricing Provenance: ${ provenanceParts.join(' · ') }`,
      `Total Cost: ${ this.formatUsd(report.totalCostUsd) } (cacheSavings=${ this.formatUsd(report.totalCacheSavingsUsd) })`,
      `Tokens: total=${ report.tokens.totalTokens } (input=${ report.tokens.inputTokens }, output=${ report.tokens.outputTokens }, cacheRead=${ report.tokens.cacheReadTokens }, cacheWrite=${ report.tokens.cacheWriteTokens })`,
      `Calls: priced=${ report.pricedCalls }, unpriced=${ report.unpricedCalls }`,
    ];

    if (report.pricingCoverage) {
      const pc = report.pricingCoverage;
      const pctLabel = pc.pricedCoveragePct !== null ? `${ pc.pricedCoveragePct.toFixed(2) }%` : 'n/a';
      const unpricedModels = pc.unpricedModels.length > 0 ? pc.unpricedModels.join(', ') : 'none';
      lines.push(
        `Pricing Coverage: pricedCoveragePct=${ pctLabel } · pricedTokens=${ pc.pricedTokens } · unpricedTokens=${ pc.unpricedTokens } · unpricedModels=${ unpricedModels }`,
        `Pricing Tiers (tokens): published_list=${ pc.tiers.published_list }, family_equivalent=${ pc.tiers.family_equivalent }, unpriced=${ pc.tiers.unpriced }`,
      );
    }

    if (report.unitEconomics) {
      const ue = report.unitEconomics;
      const perAccepted = ue.costPerAcceptedUsd !== null ? this.formatUsd(ue.costPerAcceptedUsd) : 'n/a';
      const perOutcome = ue.costPerOutcomeUsd !== null ? this.formatUsd(ue.costPerOutcomeUsd) : 'n/a';
      const tokensPerAccepted = ue.tokensPerAccepted !== null ? String(Math.round(ue.tokensPerAccepted)) : 'n/a';
      const sourceMeta = [
        ue.sourceKind ? `source=${ ue.sourceKind }` : null,
        ue.sourceRef ? `ref=${ ue.sourceRef }` : null,
        ue.sourceHash ? `hash=${ ue.sourceHash.slice(0, 12) }` : null,
        typeof ue.duplicatesCollapsed === 'number' && ue.duplicatesCollapsed > 0
          ? `duplicatesCollapsed=${ ue.duplicatesCollapsed }`
          : null,
      ].filter(Boolean).join(' · ');

      lines.push(
        `Unit Economics: accepted=${ ue.acceptedCount }, not_accepted=${ ue.notAcceptedCount }, total=${ ue.totalCount } · costPerAccepted=${ perAccepted } · costPerOutcome=${ perOutcome } · tokensPerAccepted=${ tokensPerAccepted }${ sourceMeta ? ` · ${ sourceMeta }` : '' }`,
      );
    }

    return lines;
  }

  private formatTimelineEntryLines(entry: SessionTimelineEntry, index: number): string[] {
    const headerParts = [entry.at, entry.kind];
    if (entry.toolName) headerParts.push(`tool=${ entry.toolName }`);
    if (entry.outcome) headerParts.push(this.formatOutcomeLabel(entry.outcome));

    const whereParts = [`thread=${ entry.canonicalThreadId }`, `source=${ entry.source }`];
    if (entry.agentId) whereParts.push(`agent=${ entry.agentId }`);
    if (entry.jobId) whereParts.push(`job=${ entry.jobId }`);
    if (entry.callId) whereParts.push(`callId=${ entry.callId }`);

    const lines: string[] = [
      `[${ index }] ${ headerParts.join(' · ') }`,
      `    actionId: ${ entry.actionId }`,
      `    where: ${ whereParts.join(' · ') }`,
      `    summary: ${ entry.summary }`,
    ];

    if (entry.durationMs !== null) lines.push(`    durationMs: ${ entry.durationMs }`);
    if (entry.error) lines.push(`    error: ${ entry.error }`);
    if (entry.argsPreview !== null) lines.push(`    argsPreview: ${ entry.argsPreview }`);
    if (entry.resultPreview !== null) lines.push(`    resultPreview: ${ entry.resultPreview }`);
    if (entry.outcome === 'no_result_recorded') {
      lines.push('    statusNote: no result recorded');
    } else if (entry.outcome === 'result_not_stored') {
      lines.push('    statusNote: result not stored (omitted by transcript storage truncation)');
    }

    return lines;
  }

  private formatDiagnosticLine(diag: TelemetryDiagnosticObservation): string {
    const hasPrefix = diag.message.startsWith(SessionTelemetryFormatter.DIAGNOSTIC_PREFIX);
    const body = hasPrefix
      ? diag.message
      : `${ SessionTelemetryFormatter.DIAGNOSTIC_PREFIX }: ${ diag.message }`;
    return `- [${ diag.severity.toUpperCase() }/${ diag.code }] ${ body }`;
  }

  private formatOutcomeInventoryLine(inventory: NormalizedOutcomeInventory): string {
    const refPart = inventory.sourceRef ? ` · ref=${ inventory.sourceRef }` : '';
    const dupPart = inventory.duplicatesCollapsed > 0
      ? ` · duplicatesCollapsed=${ inventory.duplicatesCollapsed }`
      : '';
    return `Outcomes: accepted=${ inventory.acceptedCount }, not_accepted=${ inventory.notAcceptedCount }, total=${ inventory.totalCount } · source=${ inventory.sourceKind }${ refPart } · hash=${ inventory.sourceHash.slice(0, 12) }${ dupPart }`;
  }

  private formatTruncatedBlock(label: string, block: Utf8TruncationResult): string[] {
    const status = block.truncated
      ? `truncated: ${ block.returnedBytes } of ${ block.totalBytes } bytes`
      : `${ block.returnedBytes } bytes`;
    const lines: string[] = [
      `${ label } (${ status }):`,
      this.indent(block.text, 2),
    ];
    if (block.truncated && block.truncationMarker && !block.text.includes(block.truncationMarker)) {
      lines.push(`  ${ block.truncationMarker }`);
    }
    return lines;
  }

  private formatCoverageLines(coverage: TelemetryCoverage): string[] {
    const lines: string[] = [
      `Coverage: complete=${ coverage.complete }, truncated=${ coverage.truncated }, scannedRows=${ coverage.scannedRows }, threads=${ coverage.threadCount }/${ coverage.threadCap } (depthCap=${ coverage.depthCap }, rowCap=${ coverage.rowCap })`,
    ];
    if (coverage.capsHit.length > 0) {
      lines.push(`Caps Hit: ${ coverage.capsHit.join(', ') }`);
    }
    if (coverage.timedOutSources.length > 0) {
      lines.push(`Timed Out Sources: ${ coverage.timedOutSources.join(', ') }`);
    }
    if (coverage.fallbackThreads.length > 0) {
      lines.push(`Fallback Threads: ${ coverage.fallbackThreads.join(', ') }`);
    }
    if (coverage.notes.length > 0) {
      lines.push('Coverage Notes:');
      for (const note of coverage.notes) {
        lines.push(`- ${ note }`);
      }
    }
    return lines;
  }

  private formatOutcomeLabel(outcome: TelemetryOutcomeState): string {
    switch (outcome) {
    case 'worked': return 'worked';
    case 'failed': return 'failed';
    case 'no_result_recorded': return 'no result recorded';
    case 'result_not_stored': return 'result not stored';
    }
  }

  private formatUsd(value: number): string {
    if (!Number.isFinite(value)) return '$0.000000';
    return `$${ value.toFixed(6) }`;
  }

  private indent(text: string, spaces: number): string {
    const pad = ' '.repeat(spaces);
    return text.split('\n').map(line => `${ pad }${ line }`).join('\n');
  }
}

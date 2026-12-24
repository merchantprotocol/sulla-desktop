// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  PricingCatalogSnapshot,
  PricingRuleDefinition,
  ResolvedPricingTier,
} from '../../app/Services/ProviderUsage/PricingCatalog';

export type {
  PricingCatalogSnapshot,
  PricingRuleDefinition,
  ResolvedPricingTier,
};

/**
 * Shared shell tool names recognized across telemetry providers (Claude, Codex,
 * Sulla runtime, and Antigravity's `run_command`).
 */
export const SHELL_TOOL_NAMES = Object.freeze([
  'exec',
  'bash',
  'shell',
  'run_shell_command',
  'command_execution',
  'run_command',
] as const);

export type ShellToolName = (typeof SHELL_TOOL_NAMES)[number];

/** Whether telemetry reads a live watermarked scope or a frozen Epic C scope. */
export type TelemetryBoundaryKind = 'live' | 'frozen_scope';

/** Normalized outcome classification for an observed tool call or action. */
export type TelemetryOutcomeState =
  | 'worked'
  | 'failed'
  | 'no_result_recorded'
  | 'result_not_stored';

/** Event sources ordered by cursor rank: 0 = job_lifecycle, 1 = transcript, 2 = chat. */
export type TelemetryTimelineSource = 'job_lifecycle' | 'transcript' | 'chat';

/** Numeric tie-breaker rank in timeline cursors: 0 = job_lifecycle, 1 = transcript, 2 = chat. */
export type TelemetrySourceRank = 0 | 1 | 2;

/** Source identifier encoded in deterministic `actionId` strings. */
export type TelemetryActionSource = 'transcript' | 'chat' | 'job';

/** Pricing catalog frozen with the boundary watermark time. */
export type TelemetryPricingContext = PricingCatalogSnapshot & {
  readonly referenceTime: string;
};

/** Wallet-scrubbed node in a resolved conversation/sub-agent execution tree. */
export interface TelemetryTreeNode {
  readonly threadId: string;
  readonly jobId: string | null;
  readonly parentThreadId: string | null;
  readonly parentJobId: string | null;
  readonly agentId: string | null;
  readonly label: string | null;
  readonly status: string | null;
  readonly createdAt: string | null;
  readonly finishedAt: string | null;
  readonly depth: number;
}

/** Normalized acceptance status for an item in an outcome inventory. */
export type OutcomeInventoryStatus = 'accepted' | 'not_accepted';

/** Single deduplicated item in a normalized outcome inventory. */
export interface NormalizedOutcomeItem {
  readonly id: string;
  readonly status: OutcomeInventoryStatus;
  readonly rawStatus?: string;
  readonly label?: string;
}

/** Source kind recorded for a normalized outcome inventory. */
export type OutcomeInventorySourceKind =
  | 'json_inline'
  | 'json_file'
  | 'markdown_inline'
  | 'markdown_file';

/** Verified, deterministic outcome inventory parsed from JSON array or Markdown checklist. */
export interface NormalizedOutcomeInventory {
  readonly sourceKind: OutcomeInventorySourceKind;
  readonly sourceRef: string | null;
  readonly sourceHash: string;
  readonly items: readonly NormalizedOutcomeItem[];
  readonly acceptedCount: number;
  readonly notAcceptedCount: number;
  readonly totalCount: number;
  readonly duplicatesCollapsed: number;
}

/** Honest accounting of scope/scan completeness, caps, fallbacks, and partial timeouts. */
export interface TelemetryCoverage {
  complete: boolean;
  truncated: boolean;
  capsHit: string[];
  scannedRows: number;
  threadCount: number;
  threadCap: number;
  depthCap: number;
  rowCap: number;
  timedOutSources: string[];
  fallbackThreads: string[];
  notes: string[];
}

/** Immutable snapshot of a `sulla_settings` aggregate usage row captured at scope freeze time. */
export interface FrozenSettingsThreadUsageRow {
  readonly property: string;
  readonly queriedThreadId: string;
  readonly rawValue: unknown;
}

/** Shared resolved boundary passed into summary, timeline, action, and cost readers. */
export interface TelemetryBoundary {
  readonly boundaryKind: TelemetryBoundaryKind;
  readonly scopeName: string | null;
  readonly seedIds: readonly string[];
  readonly resolvedThreadIds: readonly string[];
  readonly resolvedJobIds: readonly string[];
  readonly canonicalThreadMap: Readonly<Record<string, string>>;
  readonly treeNodes: readonly TelemetryTreeNode[];
  readonly through: string;
  readonly throughTranscriptId: string | null;
  readonly throughChatSeq?: string | null;
  readonly pricingContext: TelemetryPricingContext;
  readonly outcomeInventory: NormalizedOutcomeInventory | null;
  readonly frozenSettingsFallback?: readonly FrozenSettingsThreadUsageRow[];
  readonly coverage: TelemetryCoverage;
}

/** Structured validation error codes returned by telemetry validators and codecs. */
export type TelemetryValidationErrorCode =
  | 'INVALID_INPUT'
  | 'MISSING_SELECTOR'
  | 'NOT_FOUND'
  | 'INVALID_ID'
  | 'INVALID_IDS'
  | 'SCOPE_CONFLICT'
  | 'SCOPE_ALREADY_EXISTS'
  | 'INVALID_SCOPE'
  | 'INVALID_THROUGH'
  | 'INVALID_LIMIT'
  | 'INVALID_OUTPUT_LIMIT'
  | 'INVALID_CURSOR'
  | 'INVALID_ACTION_ID'
  | 'INVALID_OPTION'
  | 'CONFLICTING_OUTCOMES_INPUT'
  | 'INVALID_OUTCOME_FORMAT'
  | 'INVALID_OUTCOME_ITEM'
  | 'INVALID_OUTCOME_STATUS'
  | 'OUTCOME_STATUS_CONFLICT'
  | 'OUTCOME_PROSE_ONLY'
  | 'OUTCOME_FILE_NOT_FOUND'
  | 'OUTCOME_FILE_NOT_REGULAR'
  | 'OUTCOME_FILE_TOO_LARGE'
  | 'OUTCOME_FILE_UNREADABLE'
  | 'UNSUPPORTED_OUTCOME_FILE';

/** Alias for structured telemetry validation error codes. */
export type TelemetryErrorCode = TelemetryValidationErrorCode;

/** Structured, non-throwing error returned by validators, codecs, and outcome parsing. */
export interface TelemetryValidationError {
  readonly code: TelemetryValidationErrorCode;
  readonly message: string;
  readonly field: string | null;
}

/** Discriminated result wrapper for non-throwing telemetry operations. */
export type TelemetryResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: TelemetryValidationError };

/** Result of UTF-8 byte-accurate truncation. */
export interface Utf8TruncationResult {
  readonly text: string;
  readonly returnedBytes: number;
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly truncationMarker: string | null;
}

/**
 * Decoded opaque timeline pagination cursor (`v1:<base64url>`).
 * Uses the 5-part total-order tuple `(eventAtMs, sourceRank, primarySeq, tieId, subIndex)`:
 * - `sourceRank = 0` (job_lifecycle): `primarySeq = '0'`, `tieId = '<jobId>:<taskIndex>:<phase>'`
 * - `sourceRank = 1` (transcript):    `primarySeq = '<atm.id>'`, `tieId = '<canonicalThreadId>'`
 * - `sourceRank = 2` (chat):          `primarySeq = '<cm.seq>'`, `tieId = '<conversationId>:<messageId>'`
 */
export interface TelemetryTimelineCursor {
  readonly v: 1;
  readonly eventAtMs: number;
  readonly sourceRank: TelemetrySourceRank;
  readonly primarySeq: string;
  readonly tieId: string;
  readonly subIndex: number;
}

/** 5-part total-order sort key shared by timeline entries and decoded timeline cursors. */
export interface TelemetryCursorSortKey {
  readonly eventAtMs: number;
  readonly sourceRank: TelemetrySourceRank;
  readonly primarySeq: string;
  readonly tieId: string;
  readonly subIndex: number;
}

/** Decoded deterministic action identifier (`v1:<source>:<rowId>:<subIndex>:<canonicalThreadId>`). */
export interface TelemetryActionIdParts {
  readonly v: 1;
  readonly source: TelemetryActionSource;
  readonly rowId: string;
  readonly subIndex: number;
  readonly canonicalThreadId: string;
}

/** Token breakdown for cost accounting. */
export interface SessionCostTokens {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
}

/** Single thread/agent/job contributor row inside a cost report. */
export interface SessionCostContributor {
  readonly threadId: string;
  readonly canonicalThreadId: string;
  readonly jobId: string | null;
  readonly agentId: string | null;
  readonly label: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly tokens: SessionCostTokens;
  readonly costUsd: number;
  readonly cacheSavingsUsd: number;
  readonly pricedCalls: number;
  readonly unpricedCalls: number;
}

/** Cost rollup grouped by provider/model. */
export interface SessionCostBucket {
  readonly key: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly pricingRuleId?: string | null;
  readonly pricingTier?: ResolvedPricingTier;
  readonly tokens: SessionCostTokens;
  readonly pricedTokens?: number;
  readonly unpricedTokens?: number;
  readonly costUsd: number;
  readonly cacheSavingsUsd: number;
  readonly callCount: number;
  readonly unpricedCalls: number;
}

/** Unit economics derived when an outcome inventory is supplied. */
export interface SessionOutcomeUnitEconomics {
  readonly acceptedCount: number;
  readonly notAcceptedCount: number;
  readonly totalCount: number;
  readonly costPerAcceptedUsd: number | null;
  readonly costPerOutcomeUsd: number | null;
  readonly tokensPerAccepted: number | null;
  readonly sourceKind?: OutcomeInventorySourceKind;
  readonly sourceRef?: string | null;
  readonly sourceHash?: string;
  readonly duplicatesCollapsed?: number;
}

/** Pricing provenance and coverage summary attached to a cost report. */
export interface SessionPricingCoverage {
  readonly catalogVersion: string;
  readonly catalogHash: string;
  readonly pricedTokens: number;
  readonly unpricedTokens: number;
  readonly totalTokens: number;
  readonly pricedCoveragePct: number | null;
  readonly unpricedModels: readonly string[];
  readonly tiers: Readonly<Record<ResolvedPricingTier, number>>;
}

/** Full cost report returned by a SessionCostReader. */
export interface SessionCostReport {
  readonly boundaryKind: TelemetryBoundaryKind;
  readonly scopeName: string | null;
  readonly through: string;
  readonly pricingReferenceTime: string;
  readonly pricingCatalogVersion?: string;
  readonly pricingCatalogHash?: string;
  readonly pricingCoverage?: SessionPricingCoverage;
  readonly totalCostUsd: number;
  readonly totalCacheSavingsUsd: number;
  readonly tokens: SessionCostTokens;
  readonly pricedCalls: number;
  readonly unpricedCalls: number;
  readonly contributors: readonly SessionCostContributor[];
  readonly byModel: readonly SessionCostBucket[];
  readonly byProvider: readonly SessionCostBucket[];
  readonly unitEconomics: SessionOutcomeUnitEconomics | null;
  readonly coverage: TelemetryCoverage;
}

/** Composable reader interface implemented by Wave 2 cost reporting. */
export interface SessionCostReader {
  readCost(boundary: TelemetryBoundary): Promise<SessionCostReport>;
}

/** Diagnostic observation attached to a session summary report. */
export interface TelemetryDiagnosticObservation {
  readonly code: string;
  readonly severity: 'info' | 'warning' | 'error';
  readonly message: string;
  readonly threadId: string | null;
  readonly jobId: string | null;
  readonly toolName: string | null;
  readonly count: number;
}

/** Aggregated tool usage metric in a session summary report. */
export interface TelemetryToolUsageMetric {
  readonly toolName: string;
  readonly totalCalls: number;
  readonly workedCount: number;
  readonly failedCount: number;
  readonly noResultCount: number;
  readonly resultNotStoredCount: number;
}

/** High-level counts in a session summary report. */
export interface SessionSummaryCounts {
  readonly threads: number;
  readonly jobs: number;
  readonly toolCalls: number;
  readonly worked: number;
  readonly failed: number;
  readonly noResultRecorded: number;
  readonly resultNotStored: number;
  readonly messages: number;
  readonly lifecycleEvents: number;
}

/** Full summary report for a resolved telemetry boundary. */
export interface SessionSummaryReport {
  readonly boundaryKind: TelemetryBoundaryKind;
  readonly scopeName: string | null;
  readonly through: string;
  readonly observedStartAt: string | null;
  readonly observedEndAt: string | null;
  readonly seedIds: readonly string[];
  readonly resolvedThreadCount: number;
  readonly resolvedJobCount: number;
  readonly treeNodes: readonly TelemetryTreeNode[];
  readonly counts: SessionSummaryCounts;
  readonly topTools: readonly TelemetryToolUsageMetric[];
  readonly diagnostics: readonly TelemetryDiagnosticObservation[];
  readonly cost: SessionCostReport | null;
  readonly outcomeInventory: NormalizedOutcomeInventory | null;
  readonly coverage: TelemetryCoverage;
}

/** Single event in a chronological session timeline page. */
export interface SessionTimelineEntry {
  readonly actionId: string;
  readonly at: string;
  readonly eventAtMs: number;
  readonly source: TelemetryTimelineSource;
  readonly sourceRank: TelemetrySourceRank;
  readonly rowId: string;
  readonly primarySeq: string;
  readonly tieId: string;
  readonly subIndex: number;
  readonly threadId: string;
  readonly canonicalThreadId: string;
  readonly jobId: string | null;
  readonly agentId: string | null;
  readonly kind: string;
  readonly toolName: string | null;
  readonly callId: string | null;
  readonly outcome: TelemetryOutcomeState | null;
  readonly summary: string;
  readonly argsPreview: string | null;
  readonly resultPreview: string | null;
  readonly durationMs: number | null;
  readonly error: string | null;
}

/** Paginated chronological timeline report. */
export interface SessionTimelineReport {
  readonly boundaryKind: TelemetryBoundaryKind;
  readonly scopeName: string | null;
  readonly through: string;
  readonly entries: readonly SessionTimelineEntry[];
  readonly limit: number;
  readonly hasMore: boolean;
  readonly nextAfter: string | null;
  readonly nextCursor: string | null;
  readonly coverage: TelemetryCoverage;
}

/** Full detail report for a single action identified by `actionId`. */
export interface SessionActionDetailReport {
  readonly actionId: string;
  readonly source: TelemetryActionSource;
  readonly rowId: string;
  readonly subIndex: number;
  readonly threadId: string;
  readonly canonicalThreadId: string;
  readonly jobId: string | null;
  readonly agentId: string | null;
  readonly provider: string | null;
  readonly at: string | null;
  readonly kind: string;
  readonly toolName: string | null;
  readonly callId: string | null;
  readonly outcome: TelemetryOutcomeState | null;
  readonly summary: string | null;
  readonly error: string | null;
  readonly args: Utf8TruncationResult | null;
  readonly result: Utf8TruncationResult | null;
  readonly rawPayload: Utf8TruncationResult | null;
  readonly outputLimit: number;
  readonly coverage: TelemetryCoverage;
}

/** Normalized selector fields validated by TelemetryRequestValidator. */
export interface TelemetryScopeSelector {
  readonly scopeName: string | null;
  readonly seedIds: readonly string[];
  readonly id: string | null;
  readonly ids: readonly string[];
  readonly conversationId: string | null;
  readonly jobId: string | null;
  readonly through: string | null;
}

/** Validated input for session summary queries. */
export interface TelemetrySummaryRequest extends TelemetryScopeSelector {
  readonly includeCost: boolean;
  readonly includeDiagnostics: boolean;
  readonly outcomes?: unknown;
  readonly outcomesFile: string | null;
}

/** Validated input for paginated timeline queries. */
export interface TelemetryTimelineRequest extends TelemetryScopeSelector {
  readonly limit: number;
  readonly after: string | null;
  readonly afterCursor: TelemetryTimelineCursor | null;
  readonly includeInputs: boolean;
  readonly includeOutputs: boolean;
  readonly outputLimit: number;
}

/** Validated input for single action inspection queries. */
export interface TelemetryActionRequest {
  readonly actionId: string;
  readonly parsedActionId: TelemetryActionIdParts;
  readonly scopeName: string | null;
  readonly seedIds: readonly string[];
  readonly through: string | null;
  readonly includeInputs: boolean;
  readonly includeOutputs: boolean;
  readonly outputLimit: number;
}

/** Validated input for cost report queries. */
export interface TelemetryCostRequest extends TelemetryScopeSelector {
  readonly outcomes?: unknown;
  readonly outcomesFile: string | null;
}

/** Persisted immutable frozen analysis scope record in Postgres. */
export interface FrozenScopeRecord {
  readonly scopeName: string;
  readonly schemaVersion: number;
  readonly createdAt: string;
  readonly throughAt: string;
  readonly throughIso: string;
  readonly throughTranscriptId: string;
  readonly throughChatSeq: string;
  readonly seedIds: readonly string[];
  readonly resolvedThreadIds: readonly string[];
  readonly resolvedJobIds: readonly string[];
  readonly canonicalThreadMap: Readonly<Record<string, string>>;
  readonly treeNodes: readonly TelemetryTreeNode[];
  readonly pricingContext: TelemetryPricingContext;
  readonly outcomeInventory: NormalizedOutcomeInventory | null;
  readonly outcomeSourceHash: string | null;
  readonly frozenSettingsFallback: readonly FrozenSettingsThreadUsageRow[];
  readonly coverage: TelemetryCoverage;
  readonly manifestDigest: string;
}

/** Public immutable manifest returned by `scope_create` and `scope_show`. */
export interface FrozenScopeManifest {
  readonly scopeName: string;
  readonly schemaVersion: number;
  readonly createdAt: string;
  readonly through: string;
  readonly throughTranscriptId: string;
  readonly throughChatSeq: string;
  readonly seedIds: readonly string[];
  readonly resolvedThreadIds: readonly string[];
  readonly resolvedJobIds: readonly string[];
  readonly canonicalThreadMap: Readonly<Record<string, string>>;
  readonly treeNodes: readonly TelemetryTreeNode[];
  readonly pricingContext: TelemetryPricingContext;
  readonly outcomeInventory: NormalizedOutcomeInventory | null;
  readonly outcomeSourceHash: string | null;
  readonly frozenSettingsFallbackCount: number;
  readonly coverage: TelemetryCoverage;
  readonly manifestDigest: string;
}

/** Compact summary entry returned by `scope_list`. */
export interface FrozenScopeSummaryItem {
  readonly scopeName: string;
  readonly schemaVersion: number;
  readonly createdAt: string;
  readonly through: string;
  readonly throughTranscriptId: string;
  readonly throughChatSeq: string;
  readonly seedCount: number;
  readonly threadCount: number;
  readonly jobCount: number;
  readonly pricingCatalogVersion: string;
  readonly pricingCatalogHash: string;
  readonly hasOutcomes: boolean;
  readonly outcomeSourceHash: string | null;
  readonly manifestDigest: string;
}

/** Validated request for creating an immutable frozen analysis scope. */
export interface ScopeCreateRequest {
  readonly scopeName: string;
  readonly seedIds: readonly string[];
  readonly id: string | null;
  readonly ids: readonly string[];
  readonly conversationId: string | null;
  readonly jobId: string | null;
  readonly through: string | null;
  readonly outcomes?: unknown;
  readonly outcomesFile: string | null;
}

/** Validated request for listing immutable frozen analysis scopes. */
export interface ScopeListRequest {
  readonly limit: number;
  readonly offset: number;
}

/** Validated request for showing a single immutable frozen analysis scope. */
export interface ScopeShowRequest {
  readonly scopeName: string;
}

/** Result returned by `FrozenScopeService.createScope`. */
export interface ScopeCreateResult {
  readonly created: true;
  readonly scope: FrozenScopeManifest;
}

/** Result returned by `FrozenScopeService.listScopes`. */
export interface ScopeListResult {
  readonly scopes: readonly FrozenScopeSummaryItem[];
  readonly limit: number;
  readonly offset: number;
  readonly totalCount: number;
  readonly hasMore: boolean;
}

/** Result returned by `FrozenScopeService.showScope`. */
export interface ScopeShowResult {
  readonly scope: FrozenScopeManifest;
}

/**
 * Why an agent turn ran, classified once from the inbound framing of the
 * turn's prompt and stored in `agent_turn_facts.wake_reason`.
 */
export const WAKE_REASONS = Object.freeze([
  'human_message',
  'heartbeat',
  'peer_message',
  'orchestrator_message',
  'wait_complete',
  'child_result',
  'reminder',
  'other',
] as const);

export type WakeReason = (typeof WAKE_REASONS)[number];

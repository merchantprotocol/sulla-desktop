// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  NormalizedOutcomeInventory,
  SessionCostReport,
  SessionSummaryReport,
  SessionTimelineEntry,
  TelemetryBoundary,
  TelemetryBoundaryKind,
  TelemetryCoverage,
  TelemetryPricingContext,
  TelemetryTreeNode,
} from '../TelemetryTypes';

/** Supported portable telemetry bundle output formats. */
export type TelemetryBundleFormat = 'json' | 'ndjson';

/** Canonical schema version identifier embedded in every exported telemetry bundle. */
export const TELEMETRY_BUNDLE_SCHEMA_VERSION = 'sulla.telemetry.bundle.v1' as const;

export type TelemetryBundleSchemaVersion = typeof TELEMETRY_BUNDLE_SCHEMA_VERSION;

/**
 * Structured non-throwing error codes returned by Story 2 telemetry bundle
 * export validation, path safety checks, atomic writer, and export service.
 * Kept local to `export/` so Wave 1 Story 2 compiles independently of Story 1.
 */
export type TelemetryExportErrorCode =
  | 'EXPORT_FILE_EXISTS'
  | 'EXPORT_SYMLINK_FORBIDDEN'
  | 'EXPORT_PATH_INVALID'
  | 'EXPORT_PATH_FORBIDDEN'
  | 'EXPORT_DIR_NOT_FOUND'
  | 'EXPORT_DIR_NOT_WRITABLE'
  | 'EXPORT_WRITE_FAILED'
  | 'INVALID_OPTION'
  | 'NOT_FOUND';

/** Structured non-throwing error returned by telemetry bundle export operations. */
export interface TelemetryExportError {
  readonly code: TelemetryExportErrorCode;
  readonly message: string;
  readonly field: string | null;
}

/** Discriminated result wrapper for non-throwing telemetry export operations. */
export type TelemetryExportResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: TelemetryExportError };

/**
 * Narrow intersection over `TelemetryBoundary` carrying the optional Story 1
 * `throughChatSeq` watermark without modifying `TelemetryTypes.ts`.
 */
export type ExportableTelemetryBoundary = TelemetryBoundary & {
  readonly throughChatSeq?: string | null;
};

/** Optional frozen scope manifest metadata embedded verbatim (after wallet checks) in bundles. */
export type TelemetryExportScopeManifest = Readonly<Record<string, unknown>>;

/** Request options accepted by `TelemetryBundleExportService`. */
export interface TelemetryExportRequest {
  readonly outputPath: string;
  readonly format?: TelemetryBundleFormat;
  readonly includeInputs?: boolean;
  readonly includeOutputs?: boolean;
  readonly outputLimit?: number;
  readonly scopeManifest?: TelemetryExportScopeManifest | null;
  readonly maxTimelinePages?: number;
  readonly maxTimelineEntries?: number;
  readonly maxTranscriptRows?: number;
  readonly maxChatRows?: number;
  readonly maxBundleBytes?: number;
  readonly timeoutMs?: number;
}

/** Boundary metadata snapshot embedded in exported bundles. */
export interface TelemetryBundleBoundarySnapshot {
  readonly boundaryKind: TelemetryBoundaryKind;
  readonly scopeName: string | null;
  readonly seedIds: readonly string[];
  readonly resolvedThreadIds: readonly string[];
  readonly resolvedJobIds: readonly string[];
  readonly canonicalThreadMap: Readonly<Record<string, string>>;
  readonly treeNodes: readonly TelemetryTreeNode[];
  readonly through: string;
  readonly throughTranscriptId: string | null;
  readonly throughChatSeq: string | null;
}

/** Raw wallet-sealed `agent_transcript_messages` row included in a portable bundle. */
export interface ExportedTranscriptEntry {
  readonly rowId: string;
  readonly threadId: string;
  readonly canonicalThreadId: string;
  readonly jobId: string | null;
  readonly taskIndex: number | null;
  readonly agentId: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly eventType: string | null;
  readonly role: string | null;
  readonly at: string | null;
  readonly rawEvent: unknown;
  readonly rawEventError: string | null;
}

/** Raw wallet-sealed `conversation_messages` row included in a portable bundle. */
export interface ExportedChatEntry {
  readonly messageId: string;
  readonly seq: string;
  readonly conversationId: string;
  readonly threadId: string;
  readonly canonicalThreadId: string;
  readonly transcriptThreadId: string;
  readonly agentId: string | null;
  readonly role: string | null;
  readonly kind: string | null;
  readonly at: string | null;
  readonly content: string | null;
  readonly toolName: string | null;
  readonly callId: string | null;
  readonly toolCalls: unknown;
  readonly callJson: unknown;
  readonly toolResult: unknown;
  readonly toolResultMasked: boolean;
  readonly model: string | null;
  readonly status: string | null;
}

/** High-level counts reported in `TelemetryExportSummary` and NDJSON `footer` records. */
export interface TelemetryExportCounts {
  readonly threads: number;
  readonly jobs: number;
  readonly timelineEntries: number;
  readonly transcriptEntries: number;
  readonly chatEntries: number;
}

/** Summary receipt returned when a portable telemetry bundle is written to disk. */
export interface TelemetryExportSummary {
  readonly outputPath: string;
  readonly format: TelemetryBundleFormat;
  readonly schemaVersion: TelemetryBundleSchemaVersion;
  readonly contentDigest: string;
  readonly bytesWritten: number;
  readonly counts: TelemetryExportCounts;
  readonly boundaryKind: TelemetryBoundaryKind;
  readonly scopeName: string | null;
  readonly through: string;
  readonly coverage: TelemetryCoverage;
}

/** Complete canonical JSON bundle document (`format: 'json'`). */
export interface TelemetryBundleDocument {
  readonly schemaVersion: TelemetryBundleSchemaVersion;
  readonly exportedAt: string;
  readonly contentDigest: string;
  readonly boundary: TelemetryBundleBoundarySnapshot;
  readonly scopeManifest: TelemetryExportScopeManifest | null;
  readonly pricingSnapshot: TelemetryPricingContext;
  readonly outcomeInventory: NormalizedOutcomeInventory | null;
  readonly summary: SessionSummaryReport;
  readonly cost: SessionCostReport;
  readonly timeline: readonly SessionTimelineEntry[];
  readonly transcriptEntries: readonly ExportedTranscriptEntry[];
  readonly chatEntries: readonly ExportedChatEntry[];
  readonly coverage: TelemetryCoverage;
}

/** Header line emitted first in `ndjson` telemetry bundles. */
export interface TelemetryBundleNdjsonHeaderRecord {
  readonly recordType: 'header';
  readonly schemaVersion: TelemetryBundleSchemaVersion;
  readonly exportedAt: string;
  readonly boundary: TelemetryBundleBoundarySnapshot;
  readonly scopeManifest: TelemetryExportScopeManifest | null;
  readonly pricingSnapshot: TelemetryPricingContext;
  readonly outcomeInventory: NormalizedOutcomeInventory | null;
}

/** Summary line emitted in `ndjson` telemetry bundles. */
export interface TelemetryBundleNdjsonSummaryRecord {
  readonly recordType: 'summary';
  readonly data: SessionSummaryReport;
}

/** Cost report line emitted in `ndjson` telemetry bundles. */
export interface TelemetryBundleNdjsonCostRecord {
  readonly recordType: 'cost';
  readonly data: SessionCostReport;
}

/** Individual chronological timeline line emitted in `ndjson` telemetry bundles. */
export interface TelemetryBundleNdjsonTimelineRecord {
  readonly recordType: 'timeline_entry';
  readonly index: number;
  readonly data: SessionTimelineEntry;
}

/** Individual raw transcript row emitted in `ndjson` telemetry bundles. */
export interface TelemetryBundleNdjsonTranscriptRecord {
  readonly recordType: 'transcript_entry';
  readonly index: number;
  readonly data: ExportedTranscriptEntry;
}

/** Individual raw chat row emitted in `ndjson` telemetry bundles. */
export interface TelemetryBundleNdjsonChatRecord {
  readonly recordType: 'chat_entry';
  readonly index: number;
  readonly data: ExportedChatEntry;
}

/** Final integrity footer emitted last in `ndjson` telemetry bundles. */
export interface TelemetryBundleNdjsonFooterRecord {
  readonly recordType: 'footer';
  readonly schemaVersion: TelemetryBundleSchemaVersion;
  readonly contentDigest: string;
  readonly counts: TelemetryExportCounts;
  readonly coverage: TelemetryCoverage;
}

/** Discriminated union of every record line emitted in `format: 'ndjson'` bundles. */
export type TelemetryBundleNdjsonRecord =
  | TelemetryBundleNdjsonHeaderRecord
  | TelemetryBundleNdjsonSummaryRecord
  | TelemetryBundleNdjsonCostRecord
  | TelemetryBundleNdjsonTimelineRecord
  | TelemetryBundleNdjsonTranscriptRecord
  | TelemetryBundleNdjsonChatRecord
  | TelemetryBundleNdjsonFooterRecord;

/** Validated and dual-canonicalized destination path returned by `TelemetryExportPathGuard`. */
export interface ResolvedExportPath {
  readonly rawPath: string;
  readonly lexicalTarget: string;
  readonly realParentDir: string;
  readonly realTarget: string;
  readonly basename: string;
}

/** Minimal stat metadata required by path safety checks. */
export interface TelemetryExportFileStat {
  readonly isDirectory: boolean;
  readonly isFile: boolean;
  readonly isSymbolicLink: boolean;
}

/** Open file handle abstraction for exclusive atomic writes. */
export interface TelemetryExportFileHandle {
  writeAll(content: string | Uint8Array): Promise<number>;
  datasync(): Promise<void>;
  close(): Promise<void>;
}

/** Injectable filesystem port shared by `TelemetryExportPathGuard` and `TelemetryAtomicBundleWriter`. */
export interface TelemetryExportFileSystem {
  stat(targetPath: string): Promise<TelemetryExportFileStat>;
  lstat(targetPath: string): Promise<TelemetryExportFileStat>;
  realpath(targetPath: string): Promise<string>;
  accessWritable(targetPath: string): Promise<void>;
  openExclusive(targetPath: string, mode: number): Promise<TelemetryExportFileHandle>;
  link(existingPath: string, newPath: string): Promise<void>;
  unlink(targetPath: string): Promise<void>;
}

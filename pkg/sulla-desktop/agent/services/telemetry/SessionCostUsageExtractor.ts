// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  CliUsageTranscriptRow,
  LlmCallTranscriptRow,
  PrecedingAssistantModelTarget,
  SettingsThreadUsageRow,
} from '../../database/models/SessionCostRepository';
import { SessionCostProviderNormalizer } from './SessionCostProviderNormalizer';
import { TelemetryWalletGuard } from './TelemetryWalletGuard';

/** Origin of a normalized billable usage event before pricing. */
export type CostUsageEventSource = 'cli_claude' | 'cli_codex' | 'llm_call' | 'settings_fallback';

/** Normalized billable usage event ready for PricingCatalog evaluation. */
export interface ExtractedUsageEvent {
  readonly source: CostUsageEventSource;
  readonly rowId: string | null;
  readonly canonicalThreadId: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly freshInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly callCount: number;
  /** Pre-computed USD estimate carried by `sulla_settings` aggregate fallback rows. */
  readonly recordedCostUsd: number;
}

/** Result of extracting Claude and Codex CLI usage from transcript rows. */
export interface CliUsageExtractionResult {
  readonly events: readonly ExtractedUsageEvent[];
  readonly canonicalThreadsWithCliUsage: ReadonlySet<string>;
  readonly pendingAssistantLookups: readonly PrecedingAssistantModelTarget[];
}

/** Result of extracting deduplicated `llm_call` usage from transcript rows. */
export interface LlmCallExtractionResult {
  readonly events: readonly ExtractedUsageEvent[];
  readonly canonicalThreadsWithLlmUsage: ReadonlySet<string>;
}

/** Result of extracting deduplicated `sulla_settings` fallback usage for un-transcripted threads. */
export interface SettingsFallbackExtractionResult {
  readonly events: readonly ExtractedUsageEvent[];
  readonly fallbackCanonicalThreadIds: readonly string[];
}

interface CodexCumulativeCounters {
  readonly input: number;
  readonly cached: number;
  readonly cacheWrite: number;
  readonly output: number;
}

interface ParsedSettingsUsageCandidate {
  readonly threadId: string;
  readonly canonicalThreadId: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly freshInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly turns: number;
  readonly estimatedCostUsd: number;
}

/**
 * Extracts normalized, non-double-counted billable token events from:
 * - Claude Code `cli_event` `result` rows (strictly `event.usage`, never `modelUsage` or `total_cost_usd`),
 * - Codex `cli_event` `turn.completed` rows (monotonic cumulative deltas per `(canonicalThreadId, cliSessionId)` with reset handling, never adding `reasoning_output_tokens`),
 * - `llm_call` response rows (deduped against CLI providers when CLI usage exists on the same canonical thread),
 * - `sulla_settings` aggregate fallback rows (deduped across aliases of the same canonical thread).
 */
export class SessionCostUsageExtractor {
  constructor(
    private readonly normalizer: SessionCostProviderNormalizer = new SessionCostProviderNormalizer(),
    private readonly walletGuard: TelemetryWalletGuard = new TelemetryWalletGuard(),
  ) {}

  /** Extracts Claude (`result`) and Codex (`turn.completed`) billable events from `cli_event` rows. */
  extractCliUsage(
    rows: readonly CliUsageTranscriptRow[],
    canonicalMap: ReadonlyMap<string, string>,
    excludedThreadIds: ReadonlySet<string>,
  ): CliUsageExtractionResult {
    const deduped = this.deduplicateAndSortCliRows(rows);
    const initModelBySession = new Map<string, string>();
    const latestInitModelByThread = new Map<string, string>();
    const codexPrevBySession = new Map<string, CodexCumulativeCounters>();
    const canonicalThreadsWithCliUsage = new Set<string>();
    const pendingAssistantLookups: PrecedingAssistantModelTarget[] = [];
    const events: ExtractedUsageEvent[] = [];

    for (const row of deduped) {
      if (excludedThreadIds.has(row.threadId) || this.walletGuard.touchesWalletText(row.threadId)) {
        continue;
      }
      const canonicalThreadId = canonicalMap.get(row.threadId) ?? row.threadId;
      if (excludedThreadIds.has(canonicalThreadId) || this.walletGuard.touchesWalletText(canonicalThreadId)) {
        continue;
      }

      if (row.cliEventType === 'system' && row.cliEventSubtype === 'init') {
        const initModel = this.normalizer.usableModel(row.eventModel);
        if (initModel) {
          if (row.cliSessionId) {
            initModelBySession.set(this.sessionKey(canonicalThreadId, row.cliSessionId), initModel);
          }
          latestInitModelByThread.set(canonicalThreadId, initModel);
        }
        continue;
      }

      if (row.cliEventType === 'result') {
        const usage = row.eventUsage;
        if (!usage) continue;

        const freshInputTokens = this.safeCount(usage.input_tokens);
        const outputTokens = this.safeCount(usage.output_tokens);
        const cacheReadTokens = this.safeCount(usage.cache_read_input_tokens);
        const cacheWriteTokens = this.safeCount(usage.cache_creation_input_tokens);
        const total = freshInputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
        if (total <= 0) continue;

        canonicalThreadsWithCliUsage.add(canonicalThreadId);

        const sessionInitModel = row.cliSessionId
          ? (initModelBySession.get(this.sessionKey(canonicalThreadId, row.cliSessionId)) ?? null)
          : (latestInitModelByThread.get(canonicalThreadId) ?? null);

        const resolvedModel = this.normalizer.usableModel(row.eventModel)
          ?? this.normalizer.firstUsableModelKey(row.modelUsageKeys)
          ?? sessionInitModel
          ?? this.normalizer.usableModel(row.model);

        if (resolvedModel === null) {
          pendingAssistantLookups.push({
            resultId: row.id,
            threadId: row.threadId,
            eventAt:  row.eventAt,
          });
        }

        const provider = this.normalizer.normalizeProvider(row.provider) ?? 'claude-code';
        events.push({
          source:           'cli_claude',
          rowId:            row.id,
          canonicalThreadId,
          provider,
          model:            resolvedModel,
          freshInputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          outputTokens,
          callCount:        1,
          recordedCostUsd:  0,
        });
        continue;
      }

      if (row.cliEventType === 'turn.completed') {
        const usage = row.eventUsage;
        if (!usage) continue;

        const rawInput = this.safeCount(usage.input_tokens);
        const rawCached = this.safeCount(this.extractCodexCachedTokens(usage));
        const rawCacheWrite = this.safeCount(usage.cache_write_input_tokens ?? usage.cache_creation_input_tokens);
        // reasoning_output_tokens is already included inside output_tokens — never add it!
        const rawOutput = this.safeCount(usage.output_tokens);

        if (rawInput + rawOutput + rawCacheWrite > 0) {
          canonicalThreadsWithCliUsage.add(canonicalThreadId);
        }

        const sessionKey = this.sessionKey(canonicalThreadId, row.cliSessionId ?? '');
        const prev = codexPrevBySession.get(sessionKey);

        let deltaInput: number;
        let deltaCached: number;
        let deltaCacheWrite: number;
        let deltaOutput: number;

        if (!prev || rawInput < prev.input || rawOutput < prev.output) {
          deltaInput = rawInput;
          deltaCached = rawCached;
          deltaCacheWrite = rawCacheWrite;
          deltaOutput = rawOutput;
        } else {
          deltaInput = rawInput - prev.input;
          deltaCached = rawCached >= prev.cached ? rawCached - prev.cached : rawCached;
          deltaCacheWrite = rawCacheWrite >= prev.cacheWrite ? rawCacheWrite - prev.cacheWrite : rawCacheWrite;
          deltaOutput = rawOutput - prev.output;
        }

        codexPrevBySession.set(sessionKey, {
          input:      rawInput,
          cached:     rawCached,
          cacheWrite: rawCacheWrite,
          output:     rawOutput,
        });

        const clampedCacheRead = Math.min(deltaInput, deltaCached);
        const freshInputTokens = Math.max(0, deltaInput - clampedCacheRead);
        const cacheReadTokens = clampedCacheRead;
        const cacheWriteTokens = deltaCacheWrite;
        const outputTokens = deltaOutput;

        if (freshInputTokens + cacheReadTokens + cacheWriteTokens + outputTokens <= 0) {
          continue;
        }

        const resolvedModel = this.normalizer.usableModel(row.eventModel)
          ?? this.normalizer.usableModel(row.model);
        const provider = this.normalizer.normalizeProvider(row.provider) ?? 'codex';

        events.push({
          source:           'cli_codex',
          rowId:            row.id,
          canonicalThreadId,
          provider,
          model:            resolvedModel,
          freshInputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          outputTokens,
          callCount:        1,
          recordedCostUsd:  0,
        });
      }
    }

    return {
      events,
      canonicalThreadsWithCliUsage,
      pendingAssistantLookups,
    };
  }

  /** Applies targeted preceding `assistant` model lookups to unresolved Claude `result` events. */
  applyAssistantFallbackModels(
    events: readonly ExtractedUsageEvent[],
    assistantModelByResultId: ReadonlyMap<string, string>,
  ): ExtractedUsageEvent[] {
    if (assistantModelByResultId.size === 0) {
      return [...events];
    }

    return events.map((event) => {
      if (event.source !== 'cli_claude' || event.model !== null || event.rowId === null) {
        return event;
      }
      const fallback = this.normalizer.usableModel(assistantModelByResultId.get(event.rowId));
      if (!fallback) return event;
      return { ...event, model: fallback };
    });
  }

  /**
   * Extracts billable events from `llm_call` response rows, resolving omitted
   * provider via preceding request metadata or model-prefix inference and
   * excluding CLI-provider responses on canonical threads that already have
   * `cli_event` usage rows.
   */
  extractLlmCallUsage(
    rows: readonly LlmCallTranscriptRow[],
    canonicalMap: ReadonlyMap<string, string>,
    excludedThreadIds: ReadonlySet<string>,
    canonicalThreadsWithCliUsage: ReadonlySet<string>,
  ): LlmCallExtractionResult {
    const seenIds = new Set<string>();
    const canonicalThreadsWithLlmUsage = new Set<string>();
    const events: ExtractedUsageEvent[] = [];

    for (const row of rows) {
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);

      if (excludedThreadIds.has(row.threadId) || this.walletGuard.touchesWalletText(row.threadId)) {
        continue;
      }
      const canonicalThreadId = canonicalMap.get(row.threadId) ?? row.threadId;
      if (excludedThreadIds.has(canonicalThreadId) || this.walletGuard.touchesWalletText(canonicalThreadId)) {
        continue;
      }

      const provider = this.normalizer.normalizeProvider(row.responseProvider)
        ?? this.normalizer.normalizeProvider(row.requestProvider)
        ?? this.normalizer.inferProviderFromModel(row.model);

      // Dedup against CLI: skip CLI-provider llm_call responses whenever cli_event usage exists on this canonical thread.
      if (
        provider !== null
        && this.normalizer.isCliProvider(provider)
        && canonicalThreadsWithCliUsage.has(canonicalThreadId)
      ) {
        continue;
      }

      const prompt = row.promptTokens ?? 0;
      const completion = row.completionTokens ?? 0;
      const used = row.tokensUsed ?? 0;

      let freshInputTokens = 0;
      let outputTokens = 0;

      if (prompt > 0 && completion > 0) {
        freshInputTokens = prompt;
        outputTokens = completion;
      } else if (prompt > 0) {
        freshInputTokens = prompt;
        outputTokens = used > prompt ? used - prompt : 0;
      } else if (completion > 0) {
        freshInputTokens = used > completion ? used - completion : 0;
        outputTokens = completion;
      } else if (used > 0) {
        freshInputTokens = used;
        outputTokens = 0;
      } else {
        continue;
      }

      canonicalThreadsWithLlmUsage.add(canonicalThreadId);
      events.push({
        source:           'llm_call',
        rowId:            row.id,
        canonicalThreadId,
        provider,
        model:            this.normalizer.usableModel(row.model),
        freshInputTokens,
        cacheReadTokens:  0,
        cacheWriteTokens: 0,
        outputTokens,
        callCount:        1,
        recordedCostUsd:  0,
      });
    }

    return {
      events,
      canonicalThreadsWithLlmUsage,
    };
  }

  /**
   * Parses `sulla_settings` aggregate token usage rows for un-transcripted threads
   * (such as Antigravity) and deduplicates aliases so each canonical thread is
   * counted at most once.
   */
  extractSettingsFallbackUsage(
    rows: readonly SettingsThreadUsageRow[],
    canonicalMap: ReadonlyMap<string, string>,
    excludedThreadIds: ReadonlySet<string>,
  ): SettingsFallbackExtractionResult {
    const bestByCanonical = new Map<string, ParsedSettingsUsageCandidate>();

    for (const row of rows) {
      if (excludedThreadIds.has(row.queriedThreadId) || this.walletGuard.touchesWalletText(row.queriedThreadId)) {
        continue;
      }
      const canonicalThreadId = canonicalMap.get(row.queriedThreadId) ?? row.queriedThreadId;
      if (excludedThreadIds.has(canonicalThreadId) || this.walletGuard.touchesWalletText(canonicalThreadId)) {
        continue;
      }

      const parsed = this.parseSettingsCandidate(row, canonicalThreadId);
      if (!parsed) continue;

      const existing = bestByCanonical.get(canonicalThreadId);
      if (!existing || this.isBetterFallbackCandidate(parsed, existing, canonicalThreadId)) {
        bestByCanonical.set(canonicalThreadId, parsed);
      }
    }

    const fallbackCanonicalThreadIds = [...bestByCanonical.keys()].sort();
    const events: ExtractedUsageEvent[] = [];

    for (const canonicalThreadId of fallbackCanonicalThreadIds) {
      const chosen = bestByCanonical.get(canonicalThreadId);
      if (!chosen) continue;
      events.push({
        source:           'settings_fallback',
        rowId:            null,
        canonicalThreadId,
        provider:         chosen.provider,
        model:            chosen.model,
        freshInputTokens: chosen.freshInputTokens,
        cacheReadTokens:  chosen.cacheReadTokens,
        cacheWriteTokens: chosen.cacheWriteTokens,
        outputTokens:     chosen.outputTokens,
        callCount:        Math.max(1, chosen.turns),
        recordedCostUsd:  chosen.estimatedCostUsd,
      });
    }

    return {
      events,
      fallbackCanonicalThreadIds,
    };
  }

  private parseSettingsCandidate(
    row: SettingsThreadUsageRow,
    canonicalThreadId: string,
  ): ParsedSettingsUsageCandidate | null {
    let raw = row.rawValue;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw) as unknown;
      } catch {
        return null;
      }
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

    const record = raw as Record<string, unknown>;
    if (record.version !== 1 || typeof record.threadId !== 'string') return null;
    if (record.threadId !== row.queriedThreadId) return null;
    if (this.walletGuard.touchesWalletText(record.threadId)) return null;

    const freshInputTokens = this.safeCount(record.freshInputTokens);
    const cacheReadTokens = this.safeCount(record.cacheReadTokens);
    const cacheWriteTokens = this.safeCount(record.cacheWriteTokens);
    const outputTokens = this.safeCount(record.outputTokens);
    const totalTokens = freshInputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
    const turns = this.safeCount(record.turns);
    const estimatedCostUsd = typeof record.estimatedCostUsd === 'number'
      && Number.isFinite(record.estimatedCostUsd)
      && record.estimatedCostUsd >= 0
      ? record.estimatedCostUsd
      : 0;

    if (totalTokens <= 0 && estimatedCostUsd <= 0) return null;

    const normalizedProviders: string[] = [];
    if (Array.isArray(record.providers)) {
      const seen = new Set<string>();
      for (const entry of record.providers) {
        if (typeof entry !== 'string') continue;
        const normalized = this.normalizer.normalizeProvider(entry);
        if (normalized && !seen.has(normalized)) {
          seen.add(normalized);
          normalizedProviders.push(normalized);
        }
      }
    }

    const provider = normalizedProviders.length > 1
      ? 'mixed'
      : normalizedProviders[0] ?? null;
    const model = typeof record.model === 'string'
      ? this.normalizer.usableModel(record.model)
      : null;

    return {
      threadId:         record.threadId,
      canonicalThreadId,
      provider,
      model,
      freshInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      totalTokens,
      turns,
      estimatedCostUsd,
    };
  }

  private isBetterFallbackCandidate(
    candidate: ParsedSettingsUsageCandidate,
    existing: ParsedSettingsUsageCandidate,
    canonicalThreadId: string,
  ): boolean {
    const candidateIsCanonical = candidate.threadId === canonicalThreadId;
    const existingIsCanonical = existing.threadId === canonicalThreadId;
    if (candidateIsCanonical !== existingIsCanonical) {
      return candidateIsCanonical;
    }
    if (candidate.totalTokens !== existing.totalTokens) {
      return candidate.totalTokens > existing.totalTokens;
    }
    if (candidate.turns !== existing.turns) {
      return candidate.turns > existing.turns;
    }
    if (candidate.estimatedCostUsd !== existing.estimatedCostUsd) {
      return candidate.estimatedCostUsd > existing.estimatedCostUsd;
    }
    return candidate.threadId < existing.threadId;
  }

  private deduplicateAndSortCliRows(rows: readonly CliUsageTranscriptRow[]): CliUsageTranscriptRow[] {
    const unique: CliUsageTranscriptRow[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      unique.push(row);
    }

    unique.sort((left, right) => {
      const leftMs = Date.parse(left.eventAt);
      const rightMs = Date.parse(right.eventAt);
      if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
        return leftMs - rightMs;
      }
      if (left.eventAt !== right.eventAt) {
        return left.eventAt < right.eventAt ? -1 : 1;
      }
      return this.compareRowIds(left.id, right.id);
    });

    return unique;
  }

  private compareRowIds(left: string, right: string): number {
    if (/^\d+$/.test(left) && /^\d+$/.test(right)) {
      const leftBig = BigInt(left);
      const rightBig = BigInt(right);
      if (leftBig < rightBig) return -1;
      if (leftBig > rightBig) return 1;
      return 0;
    }
    return left < right ? -1 : left > right ? 1 : 0;
  }

  private sessionKey(canonicalThreadId: string, cliSessionId: string): string {
    return `${ canonicalThreadId }\u0000${ cliSessionId }`;
  }

  private extractCodexCachedTokens(usage: Readonly<Record<string, unknown>>): unknown {
    const direct = usage.cached_input_tokens ?? usage.cache_read_input_tokens;
    if (direct !== undefined && direct !== null) {
      return direct;
    }
    const details = usage.input_tokens_details;
    if (details && typeof details === 'object' && !Array.isArray(details)) {
      return (details as Readonly<Record<string, unknown>>).cached_tokens;
    }
    return undefined;
  }

  private safeCount(value: unknown): number {
    if (typeof value === 'number') {
      return Number.isFinite(value) && value >= 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value)) : 0;
    }
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed >= 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(parsed)) : 0;
    }
    return 0;
  }
}

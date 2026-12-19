// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';

import type {
  NormalizedOutcomeInventory,
  NormalizedOutcomeItem,
  OutcomeInventorySourceKind,
  OutcomeInventoryStatus,
  TelemetryResult,
  TelemetryValidationErrorCode,
} from './TelemetryTypes';
import { TelemetryWalletGuard } from './TelemetryWalletGuard';

/** File metadata returned before reading an outcomes file from disk. */
export interface OutcomeFileStat {
  readonly isFile: boolean;
  readonly sizeBytes: number;
}

/** Injectable filesystem seam for stat-checking and reading outcome files. */
export interface OutcomeFileReader {
  statFile(filePath: string): Promise<OutcomeFileStat>;
  readText(filePath: string): Promise<string>;
}

/** Default Node filesystem implementation of OutcomeFileReader. */
export class FsOutcomeFileReader implements OutcomeFileReader {
  async statFile(filePath: string): Promise<OutcomeFileStat> {
    const info = await stat(filePath);
    return {
      isFile:    info.isFile(),
      sizeBytes: info.size,
    };
  }

  readText(filePath: string): Promise<string> {
    return readFile(filePath, 'utf8');
  }
}

/** Input accepted by `OutcomeInventoryService.load()`. */
export interface OutcomeInventoryLoadInput {
  readonly scope?: string | null;
  readonly outcomes?: unknown;
  readonly outcomesFile?: string | null;
}

/**
 * Strictly parses structured outcome inventories from either:
 * 1. A JSON array (inline or `.json` file) of `{ id: string, status: string | boolean }`, or
 * 2. A Markdown checklist (inline or `.md` / `ACCEPTANCE*.md` file) with `- [x]` / `- [ ]` lines.
 *
 * Enforces mutual exclusion (`outcomes` vs `outcomesFile`, and neither alongside
 * `scope`), `stat()`s files before reading (must exist, be a regular file, and
 * be <= 1 MiB), rejects prose-only Markdown, unrecognized statuses, malformed
 * entries, and conflicting statuses for the same ID, and scrubs parsed outcome
 * strings and `sourceRef` through `TelemetryWalletGuard`.
 */
export class OutcomeInventoryService {
  static readonly MAX_FILE_BYTES = 1_048_576; // 1 MiB

  private static readonly CHECKLIST_LINE_RE = /^\s*[-*]\s*\[([ xX])\]\s+(.+)$/;
  private static readonly LEADING_ID_RE =
    /^(?:\*\*|`)?([A-Za-z][A-Za-z0-9_.-]{0,31})(?:\*\*|`)?(?:(\s*[:·—–]|\s+-\s+)|\s+|$)/;

  private static readonly ACCEPTED_STATUSES: ReadonlySet<string> = new Set([
    'accepted',
    'pass',
    'passed',
    'done',
    'complete',
    'completed',
    'true',
  ]);

  private static readonly NOT_ACCEPTED_STATUSES: ReadonlySet<string> = new Set([
    'not_accepted',
    'fail',
    'failed',
    'pending',
    'open',
    'blocked',
    'skipped',
    'false',
  ]);

  constructor(
    private readonly fileReader: OutcomeFileReader = new FsOutcomeFileReader(),
    private readonly walletGuard: TelemetryWalletGuard = new TelemetryWalletGuard(),
  ) {}

  /** Loads and normalizes an outcome inventory from inline input or an `outcomesFile` path. */
  async load(input: OutcomeInventoryLoadInput): Promise<TelemetryResult<NormalizedOutcomeInventory>> {
    const hasScope = input.scope !== undefined && input.scope !== null;
    const hasInline = input.outcomes !== undefined;
    const hasFile = input.outcomesFile !== undefined && input.outcomesFile !== null;

    if (hasScope && (hasInline || hasFile)) {
      return this.fail(
        'SCOPE_CONFLICT',
        'Cannot combine "scope" with "outcomes" or "outcomesFile".',
        'scope',
      );
    }

    if (hasInline && hasFile) {
      return this.fail(
        'CONFLICTING_OUTCOMES_INPUT',
        'Provide either inline "outcomes" or "outcomesFile", not both.',
        'outcomes',
      );
    }

    if (hasFile) {
      return this.loadFromFile(input.outcomesFile as string);
    }

    if (hasInline) {
      return this.parseInline(input.outcomes);
    }

    return this.fail('INVALID_OUTCOME_FORMAT', 'No outcome inventory input was provided.', 'outcomes');
  }

  /**
   * Calls `stat()` before reading an outcomes file (`.json` or `.md` / `ACCEPTANCE*.md`),
   * returning structured validation errors if missing, not a regular file, or > 1 MiB.
   */
  async loadFromFile(filePath: string): Promise<TelemetryResult<NormalizedOutcomeInventory>> {
    const trimmed = typeof filePath === 'string' ? filePath.trim() : '';
    if (trimmed.length === 0) {
      return this.fail('OUTCOME_FILE_UNREADABLE', 'Outcome file path must be a non-empty string.', 'outcomesFile');
    }

    const safeDisplayPath = this.walletGuard.scrubSafeLabel(trimmed, '<redacted>') ?? '<redacted>';
    const ext = extname(trimmed).toLowerCase();
    if (ext !== '.json' && ext !== '.md' && ext !== '.markdown') {
      return this.fail(
        'UNSUPPORTED_OUTCOME_FILE',
        `Unsupported outcome file extension "${ ext || '(none)' }". Expected ".json" or ".md".`,
        'outcomesFile',
      );
    }

    let fileStat: OutcomeFileStat;
    try {
      fileStat = await this.fileReader.statFile(trimmed);
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'ENOENT') {
        return this.fail('OUTCOME_FILE_NOT_FOUND', `Outcome file "${ safeDisplayPath }" does not exist.`, 'outcomesFile');
      }
      return this.fail('OUTCOME_FILE_UNREADABLE', `Could not stat outcome file "${ safeDisplayPath }".`, 'outcomesFile');
    }

    if (!fileStat.isFile) {
      return this.fail(
        'OUTCOME_FILE_NOT_REGULAR',
        `Outcome file "${ safeDisplayPath }" must be a regular file.`,
        'outcomesFile',
      );
    }

    if (!Number.isFinite(fileStat.sizeBytes) || fileStat.sizeBytes > OutcomeInventoryService.MAX_FILE_BYTES) {
      return this.fail(
        'OUTCOME_FILE_TOO_LARGE',
        `Outcome file "${ safeDisplayPath }" exceeds maximum size of ${ OutcomeInventoryService.MAX_FILE_BYTES } bytes (1 MiB).`,
        'outcomesFile',
      );
    }

    let content: string;
    try {
      content = await this.fileReader.readText(trimmed);
    } catch {
      return this.fail('OUTCOME_FILE_UNREADABLE', `Could not read outcome file "${ safeDisplayPath }".`, 'outcomesFile');
    }

    if (Buffer.byteLength(content, 'utf8') > OutcomeInventoryService.MAX_FILE_BYTES) {
      return this.fail(
        'OUTCOME_FILE_TOO_LARGE',
        `Outcome file "${ safeDisplayPath }" exceeds maximum size of ${ OutcomeInventoryService.MAX_FILE_BYTES } bytes (1 MiB).`,
        'outcomesFile',
      );
    }

    if (ext === '.json') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch {
        return this.fail('INVALID_OUTCOME_FORMAT', `Outcome JSON file "${ safeDisplayPath }" contains invalid JSON.`, 'outcomesFile');
      }
      return this.parseJsonArray(parsed, 'json_file', trimmed);
    }

    return this.parseMarkdownChecklist(content, 'markdown_file', trimmed);
  }

  /** Parses an inline JSON array, JSON string, or Markdown checklist string. */
  parseInline(raw: unknown): TelemetryResult<NormalizedOutcomeInventory> {
    if (Array.isArray(raw)) {
      return this.parseJsonArray(raw, 'json_inline', null);
    }

    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length === 0) {
        return this.fail('OUTCOME_PROSE_ONLY', 'Outcome inventory text is empty; expected a JSON array or Markdown checklist.', 'outcomes');
      }

      if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          return this.fail('INVALID_OUTCOME_FORMAT', 'Outcome string looks like JSON but could not be parsed.', 'outcomes');
        }
        return this.parseJsonArray(parsed, 'json_inline', null);
      }

      return this.parseMarkdownChecklist(raw, 'markdown_inline', null);
    }

    return this.fail(
      'INVALID_OUTCOME_FORMAT',
      'Inline outcomes must be a JSON array of { id, status } objects or a Markdown checklist string.',
      'outcomes',
    );
  }

  /** Strictly parses a JSON array of `{ id: string, status: string | boolean }` entries. */
  parseJsonArray(
    raw: unknown,
    sourceKind: Extract<OutcomeInventorySourceKind, 'json_inline' | 'json_file'> = 'json_inline',
    sourceRef: string | null = null,
  ): TelemetryResult<NormalizedOutcomeInventory> {
    if (!Array.isArray(raw)) {
      return this.fail(
        'INVALID_OUTCOME_FORMAT',
        'JSON outcome inventory must be an array of { id, status } objects.',
        'outcomes',
      );
    }

    const parsedItems: NormalizedOutcomeItem[] = [];
    for (let i = 0; i < raw.length; i++) {
      const entry = raw[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return this.fail('INVALID_OUTCOME_ITEM', `Outcome item at index ${ i } must be an object.`, `outcomes[${ i }]`);
      }

      const record = entry as Record<string, unknown>;
      if (typeof record.id !== 'string' || record.id.trim().length === 0) {
        return this.fail(
          'INVALID_OUTCOME_ITEM',
          `Outcome item at index ${ i } must have a non-empty string "id".`,
          `outcomes[${ i }].id`,
        );
      }

      const normalizedStatus = this.normalizeJsonStatus(record.status);
      if (!normalizedStatus) {
        const safeId = this.walletGuard.scrubSafeLabel(record.id.trim(), '<redacted>') ?? '<redacted>';
        const safeStatus = this.walletGuard.scrubSafeLabel(String(record.status), '<redacted>') ?? '<redacted>';
        return this.fail(
          'INVALID_OUTCOME_STATUS',
          `Outcome item "${ safeId }" has unrecognized status "${ safeStatus }".`,
          `outcomes[${ i }].status`,
        );
      }

      const label = typeof record.label === 'string' && record.label.trim().length > 0
        ? record.label.trim()
        : undefined;

      parsedItems.push({
        id:        record.id.trim(),
        status:    normalizedStatus,
        rawStatus: String(record.status),
        ...(label ? { label } : {}),
      });
    }

    return this.buildNormalizedInventory(parsedItems, sourceKind, sourceRef);
  }

  /** Strictly parses Markdown checklist items; rejects prose-only Markdown with zero checklist lines. */
  parseMarkdownChecklist(
    markdown: string,
    sourceKind: Extract<OutcomeInventorySourceKind, 'markdown_inline' | 'markdown_file'> = 'markdown_inline',
    sourceRef: string | null = null,
  ): TelemetryResult<NormalizedOutcomeInventory> {
    if (typeof markdown !== 'string') {
      return this.fail('INVALID_OUTCOME_FORMAT', 'Markdown outcome inventory must be a string.', 'outcomes');
    }

    const lines = markdown.split(/\r?\n/);
    const parsedItems: NormalizedOutcomeItem[] = [];

    for (const line of lines) {
      const match = OutcomeInventoryService.CHECKLIST_LINE_RE.exec(line);
      if (!match) continue;

      const checked = match[1].toLowerCase() === 'x';
      const body = match[2].replace(/\s+/g, ' ').trim();
      if (body.length === 0) continue;

      const id = this.extractChecklistId(body);
      parsedItems.push({
        id,
        status:    checked ? 'accepted' : 'not_accepted',
        rawStatus: checked ? '[x]' : '[ ]',
        label:     body,
      });
    }

    if (parsedItems.length === 0) {
      return this.fail(
        'OUTCOME_PROSE_ONLY',
        'Markdown outcome inventory contains zero checklist items ("- [x]" / "- [ ]"); prose-only Markdown is rejected.',
        'outcomes',
      );
    }

    return this.buildNormalizedInventory(parsedItems, sourceKind, sourceRef);
  }

  /**
   * Extracts a leading structured ID (e.g. `T1`, `A1`, `S8`, `REQ-12: ...`) when
   * present, otherwise falls back to the trimmed normalized item text so plain
   * prose items never falsely collide on their first English word.
   */
  private extractChecklistId(normalizedBody: string): string {
    const match = OutcomeInventoryService.LEADING_ID_RE.exec(normalizedBody);
    if (!match) return normalizedBody;

    const rawToken = match[1];
    const explicitDelimiter = match[2];
    const token = rawToken.replace(/\.+$/, '');
    if (token.length === 0) return normalizedBody;

    const isEntireLine = match[0].length === normalizedBody.length;
    const looksLikeCodeId = /[0-9_.-]/.test(token);

    if (explicitDelimiter || isEntireLine || looksLikeCodeId) {
      return token;
    }

    return normalizedBody;
  }

  private normalizeJsonStatus(raw: unknown): OutcomeInventoryStatus | null {
    if (typeof raw === 'boolean') {
      return raw ? 'accepted' : 'not_accepted';
    }
    if (typeof raw !== 'string') {
      return null;
    }
    const lowered = raw.trim().toLowerCase();
    if (OutcomeInventoryService.ACCEPTED_STATUSES.has(lowered)) {
      return 'accepted';
    }
    if (OutcomeInventoryService.NOT_ACCEPTED_STATUSES.has(lowered)) {
      return 'not_accepted';
    }
    return null;
  }

  private buildNormalizedInventory(
    rawItems: readonly NormalizedOutcomeItem[],
    sourceKind: OutcomeInventorySourceKind,
    sourceRef: string | null,
  ): TelemetryResult<NormalizedOutcomeInventory> {
    const safeSourceRef = this.walletGuard.scrubSafeLabel(sourceRef, null);
    const seen = new Map<string, NormalizedOutcomeItem>();
    const deduplicated: NormalizedOutcomeItem[] = [];
    let duplicatesCollapsed = 0;

    for (const rawItem of rawItems) {
      // Defense-in-depth wallet guard across parsed outcome strings.
      if (
        this.walletGuard.touchesWalletText(rawItem.id)
        || this.walletGuard.touchesWalletText(rawItem.rawStatus)
      ) {
        continue;
      }

      const scrubbedLabel = this.walletGuard.scrubSafeLabel(rawItem.label, null);
      const item: NormalizedOutcomeItem = {
        id:        rawItem.id,
        status:    rawItem.status,
        rawStatus: rawItem.rawStatus,
        ...(scrubbedLabel ? { label: scrubbedLabel } : {}),
      };

      const existing = seen.get(item.id);
      if (!existing) {
        seen.set(item.id, item);
        deduplicated.push(item);
        continue;
      }

      if (existing.status === item.status) {
        duplicatesCollapsed += 1;
        continue;
      }

      return this.fail(
        'OUTCOME_STATUS_CONFLICT',
        `Conflicting outcome statuses for "${ item.id }" ("${ existing.status }" vs "${ item.status }").`,
        'outcomes',
      );
    }

    let acceptedCount = 0;
    let notAcceptedCount = 0;
    for (const item of deduplicated) {
      if (item.status === 'accepted') acceptedCount += 1;
      else notAcceptedCount += 1;
    }

    const sourceHash = this.computeSourceHash(deduplicated);

    const inventory: NormalizedOutcomeInventory = {
      sourceKind,
      sourceRef: safeSourceRef,
      sourceHash,
      items:     deduplicated,
      acceptedCount,
      notAcceptedCount,
      totalCount: deduplicated.length,
      duplicatesCollapsed,
    };

    this.walletGuard.assertNoWalletLeak(inventory, undefined, 'outcome inventory');

    return { ok: true, value: inventory };
  }

  /** Deterministic SHA-256 over canonical sorted `(id, status)` pairs. */
  private computeSourceHash(items: readonly NormalizedOutcomeItem[]): string {
    const canonical = [...items]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(item => [item.id, item.status] as const);
    return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
  }

  private fail(code: TelemetryValidationErrorCode, message: string, field: string | null): TelemetryResult<never> {
    return { ok: false, error: { code, message, field } };
  }
}

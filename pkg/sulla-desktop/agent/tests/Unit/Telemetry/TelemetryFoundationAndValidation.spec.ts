// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import {
  OutcomeInventoryService,
  type OutcomeFileReader,
} from '@pkg/agent/services/telemetry/OutcomeInventoryService';
import { SessionTelemetryFormatter } from '@pkg/agent/services/telemetry/SessionTelemetryFormatter';
import { TelemetryCursorCodec } from '@pkg/agent/services/telemetry/TelemetryCursorCodec';
import { TelemetryRequestValidator } from '@pkg/agent/services/telemetry/TelemetryRequestValidator';
import { Utf8ByteTruncator } from '@pkg/agent/services/telemetry/Utf8ByteTruncator';

function fakeFileReader(files: Record<string, { isFile: boolean; content?: string; sizeBytes?: number }>): OutcomeFileReader {
  return {
    async statFile(filePath: string) {
      const entry = files[filePath];
      if (!entry) {
        const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        throw err;
      }
      return {
        isFile:    entry.isFile,
        sizeBytes: entry.sizeBytes ?? Buffer.byteLength(entry.content ?? '', 'utf8'),
      };
    },
    async readText(filePath: string) {
      const entry = files[filePath];
      if (!entry || entry.content === undefined) {
        throw new Error('EACCES');
      }
      return entry.content;
    },
  };
}

describe('Utf8ByteTruncator (T3 byte-cap safety)', () => {
  const truncator = new Utf8ByteTruncator();

  // Story: Agents inspecting a large action payload get an exact UTF-8 byte cap with a clear truncation marker so context never blows up or splits multi-byte characters
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T3)
  // Catches: char-length slicing exceeding UTF-8 byte limits, broken surrogate pairs, or missing truncation markers
  it('enforces UTF-8 byte caps across ASCII and multi-byte Unicode without splitting code points', () => {
    const emojiText = '🚀'.repeat(40); // 160 UTF-8 bytes
    const truncated = truncator.truncate(emojiText, 72);

    expect(truncated.truncated).toBe(true);
    expect(truncated.totalBytes).toBe(160);
    expect(truncated.returnedBytes).toBeLessThanOrEqual(72);
    expect(Buffer.byteLength(truncated.text, 'utf8')).toBe(truncated.returnedBytes);
    expect(truncated.truncationMarker).toContain('truncated');
    expect(truncated.text).toContain(truncated.truncationMarker!);
    expect(truncated.text).not.toContain('\uFFFD');

    const exact = truncator.truncate('こんにちは', 15); // 5 chars * 3 bytes = 15 bytes
    expect(exact.truncated).toBe(false);
    expect(exact.returnedBytes).toBe(15);
    expect(exact.truncationMarker).toBeNull();

    // Budget smaller than marker itself still stays within budget and exposes structured marker.
    const tiny = truncator.truncate('héllo 🚀 world', 5);
    expect(tiny.truncated).toBe(true);
    expect(Buffer.byteLength(tiny.text, 'utf8')).toBeLessThanOrEqual(5);
    expect(tiny.truncationMarker).toContain('truncated');

    // Zero budget returns empty string cleanly.
    const zero = truncator.truncate('abc', 0);
    expect(zero.text).toBe('');
    expect(zero.returnedBytes).toBe(0);
    expect(zero.truncated).toBe(true);
  });
});

describe('OutcomeInventoryService (T7 structured outcome parsing & T10 validation)', () => {
  // Story: Cost reports can divide spend by an independent JSON array or ACCEPTANCE*.md checklist with exact counts and duplicate collapsing
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T7)
  // Catches: wrong numerator/denominator, double-counted duplicate rows, or broken checklist/JSON parsing
  it('parses JSON arrays and ACCEPTANCE*.md checklists with duplicate collapsing and stable hashing', async() => {
    const service = new OutcomeInventoryService(fakeFileReader({
      '/docs/ACCEPTANCE-epic-b.md': {
        isFile:  true,
        content: [
          '# Acceptance',
          '- [x] T1 Session summary works',
          '- [X] T2 Timeline pagination works',
          '- [x] T1 Session summary works', // identical duplicate collapses once
          '- [ ] T3 Single action detail pending',
        ].join('\n'),
      },
    }));

    const mdResult = await service.load({ outcomesFile: '/docs/ACCEPTANCE-epic-b.md' });
    expect(mdResult.ok).toBe(true);
    if (!mdResult.ok) return;
    expect(mdResult.value.sourceKind).toBe('markdown_file');
    expect(mdResult.value.acceptedCount).toBe(2);
    expect(mdResult.value.notAcceptedCount).toBe(1);
    expect(mdResult.value.totalCount).toBe(3);
    expect(mdResult.value.duplicatesCollapsed).toBe(1);
    expect(mdResult.value.sourceHash).toMatch(/^[0-9a-f]{64}$/);

    const jsonResult = await service.load({
      outcomes: [
        { id: 'T1', status: 'accepted' },
        { id: 'T1', status: 'passed' }, // same normalized status collapses
        { id: 'T2', status: true },
        { id: 'T3', status: 'failed' },
        { id: 'T4', status: false },
      ],
    });
    expect(jsonResult.ok).toBe(true);
    if (!jsonResult.ok) return;
    expect(jsonResult.value.sourceKind).toBe('json_inline');
    expect(jsonResult.value.acceptedCount).toBe(2);
    expect(jsonResult.value.notAcceptedCount).toBe(2);
    expect(jsonResult.value.totalCount).toBe(4);
    expect(jsonResult.value.duplicatesCollapsed).toBe(1);
  });

  // Story: Conflicting outcome statuses, prose-only Markdown, and malformed or oversized outcome files fail with clear validation errors instead of guessing
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T7, T10)
  // Catches: silent guessing on prose files, arbitrary status resolution on conflicting duplicates, or unhandled FS/JSON exceptions
  it('rejects conflicting statuses, prose-only markdown, and invalid/oversized/missing outcome files', async() => {
    const reader = fakeFileReader({
      '/docs/prose.md':     { isFile: true, content: '# Notes\nEverything looks great and ships soon.' },
      '/docs/bad.json':     { isFile: true, content: '{not-json' },
      '/docs/dir.md':       { isFile: false, content: '' },
      '/docs/huge.json':    { isFile: true, sizeBytes: OutcomeInventoryService.MAX_FILE_BYTES + 1, content: '[]' },
      '/docs/notes.txt':    { isFile: true, content: '- [x] T1 done' },
    });
    const service = new OutcomeInventoryService(reader);

    const conflictJson = await service.load({
      outcomes: [
        { id: 'T1', status: 'accepted' },
        { id: 'T1', status: 'failed' },
      ],
    });
    expect(conflictJson.ok).toBe(false);
    if (!conflictJson.ok) expect(conflictJson.error.code).toBe('OUTCOME_STATUS_CONFLICT');

    const conflictMd = await service.load({
      outcomes: '- [x] T1 done\n- [ ] T1 not done\n',
    });
    expect(conflictMd.ok).toBe(false);
    if (!conflictMd.ok) expect(conflictMd.error.code).toBe('OUTCOME_STATUS_CONFLICT');

    const prose = await service.load({ outcomesFile: '/docs/prose.md' });
    expect(prose.ok).toBe(false);
    if (!prose.ok) expect(prose.error.code).toBe('OUTCOME_PROSE_ONLY');

    const missing = await service.load({ outcomesFile: '/docs/missing.md' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('OUTCOME_FILE_NOT_FOUND');

    const notRegular = await service.load({ outcomesFile: '/docs/dir.md' });
    expect(notRegular.ok).toBe(false);
    if (!notRegular.ok) expect(notRegular.error.code).toBe('OUTCOME_FILE_NOT_REGULAR');

    const tooLarge = await service.load({ outcomesFile: '/docs/huge.json' });
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.error.code).toBe('OUTCOME_FILE_TOO_LARGE');

    const unsupported = await service.load({ outcomesFile: '/docs/notes.txt' });
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) expect(unsupported.error.code).toBe('UNSUPPORTED_OUTCOME_FILE');

    const malformedJson = await service.load({ outcomesFile: '/docs/bad.json' });
    expect(malformedJson.ok).toBe(false);
    if (!malformedJson.ok) expect(malformedJson.error.code).toBe('INVALID_OUTCOME_FORMAT');

    const unknownStatus = await service.load({ outcomes: [{ id: 'T1', status: 'maybe' }] });
    expect(unknownStatus.ok).toBe(false);
    if (!unknownStatus.ok) expect(unknownStatus.error.code).toBe('INVALID_OUTCOME_STATUS');

    const bothInputs = await service.load({ outcomes: [{ id: 'T1', status: 'pass' }], outcomesFile: '/docs/prose.md' });
    expect(bothInputs.ok).toBe(false);
    if (!bothInputs.ok) expect(bothInputs.error.code).toBe('CONFLICTING_OUTCOMES_INPUT');
  });
});

describe('TelemetryRequestValidator, TelemetryCursorCodec & Formatter (T10 & Epic C hook)', () => {
  const codec = new TelemetryCursorCodec();
  const validator = new TelemetryRequestValidator(codec);
  const formatter = new SessionTelemetryFormatter();

  // Story: Invalid telemetry arguments, cursors, action IDs, timestamps, formats, and scope conflicts return clean structured errors without throwing
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T10)
  // Catches: invalid inputs crashing the tool or silently combining frozen scope with live selectors/bounds
  it('returns structured errors for invalid selectors, limits, timestamps, cursors, actionIds, format, and scope conflicts', () => {
    expect(validator.validateSummary({})).toMatchObject({ ok: false, error: { code: 'MISSING_SELECTOR' } });
    expect(validator.validateSummary({ id: '   ' })).toMatchObject({ ok: false, error: { code: 'INVALID_ID' } });
    expect(validator.validateSummary({ id: 'conv-1', through: '2026-12-16' })).toMatchObject({ ok: false, error: { code: 'INVALID_THROUGH' } });
    expect(validator.validateSummary({ id: 'conv-1', through: '2026-02-30T10:00:00Z' })).toMatchObject({ ok: false, error: { code: 'INVALID_THROUGH' } });

    expect(validator.validateTimeline({ id: 'conv-1', limit: 0 })).toMatchObject({ ok: false, error: { code: 'INVALID_LIMIT' } });
    expect(validator.validateTimeline({ id: 'conv-1', limit: -5 })).toMatchObject({ ok: false, error: { code: 'INVALID_LIMIT' } });
    expect(validator.validateTimeline({ id: 'conv-1', limit: 501 })).toMatchObject({ ok: false, error: { code: 'INVALID_LIMIT' } });
    expect(validator.validateTimeline({ id: 'conv-1', outputLimit: 0 })).toMatchObject({ ok: false, error: { code: 'INVALID_OUTPUT_LIMIT' } });
    expect(validator.validateTimeline({ id: 'conv-1', outputLimit: 999_999 })).toMatchObject({ ok: false, error: { code: 'INVALID_OUTPUT_LIMIT' } });
    expect(validator.validateTimeline({ id: 'conv-1', after: 'bad-cursor' })).toMatchObject({ ok: false, error: { code: 'INVALID_CURSOR' } });
    expect(validator.validateTimeline({ id: 'conv-1', after: 'v2:e30' })).toMatchObject({ ok: false, error: { code: 'INVALID_CURSOR' } });

    expect(validator.validateAction({ actionId: 'not-an-action' })).toMatchObject({ ok: false, error: { code: 'INVALID_ACTION_ID' } });
    expect(validator.validateAction({ actionId: 'v1:transcript:42:-1:thread-1' })).toMatchObject({ ok: false, error: { code: 'INVALID_ACTION_ID' } });
    expect(validator.validateAction({ actionId: 'v1:transcript:42:0:thread-1', outputLimit: -10 })).toMatchObject({ ok: false, error: { code: 'INVALID_OUTPUT_LIMIT' } });

    // Epic C frozen-scope mutual exclusion (SCOPE_CONFLICT)
    for (const conflicting of [
      { scope: 'epic-b', id: 'conv-1' },
      { scope: 'epic-b', ids: ['conv-1'] },
      { scope: 'epic-b', conversationId: 'conv-1' },
      { scope: 'epic-b', jobId: 'job-1' },
      { scope: 'epic-b', through: '2026-12-16T12:00:00Z' },
      { scope: 'epic-b', since: '2026-12-15T00:00:00Z' },
      { scope: 'epic-b', before: '2026-12-17T00:00:00Z' },
      { scope: 'epic-b', outcomes: [{ id: 'T1', status: 'pass' }] },
      { scope: 'epic-b', outcomesFile: '/tmp/outcomes.json' },
    ]) {
      expect(validator.validateCost(conflicting)).toMatchObject({ ok: false, error: { code: 'SCOPE_CONFLICT' } });
    }

    // Valid scope-only request passes cleanly
    expect(validator.validateCost({ scope: 'epic-b-frozen' })).toMatchObject({
      ok:    true,
      value: { scopeName: 'epic-b-frozen', seedIds: [], through: null },
    });

    // Invalid format returns INVALID_OPTION
    expect(formatter.resolveFormat('yaml')).toMatchObject({
      ok:    false,
      error: { code: 'INVALID_OPTION', field: 'format' },
    });
  });

  // Story: Timeline cursors round-trip losslessly and define a strict BigInt-safe total ordering across sources and tie-breakers
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T2)
  // Catches: BigInt overflow in primarySeq comparison or cursor tie-breaker inversions causing duplicate or skipped timeline entries
  it('round-trips cursors and orders 5-part keys deterministically with BigInt-safe primarySeq', () => {
    const jobKey = codec.buildJobLifecycleCursor(1_765_900_000_000, 'job-1', 0, 'started', 0);
    const txSmall = codec.buildTranscriptCursor(1_765_900_000_000, '9007199254740993', 'thread-a', 0);
    const txBig = codec.buildTranscriptCursor(1_765_900_000_000, '9007199254740994', 'thread-a', 0);
    const txSub1 = codec.buildTranscriptCursor(1_765_900_000_000, '9007199254740994', 'thread-a', 1);
    const chatKey = codec.buildChatCursor(1_765_900_000_000, '5', 'conv-a', 'msg-1', 0);

    const encoded = codec.encodeCursor(txSmall);
    const decoded = codec.decodeCursor(encoded);
    expect(decoded).toEqual({ ok: true, value: txSmall });

    const ordered = [chatKey, txSub1, txBig, jobKey, txSmall].sort((a, b) => codec.compareCursorKeys(a, b));
    expect(ordered).toEqual([jobKey, txSmall, txBig, txSub1, chatKey]);
    expect(codec.isAfterCursor(txBig, txSmall, 'asc')).toBe(true);
    expect(codec.isAfterCursor(txSmall, txSmall, 'asc')).toBe(false);
  });
});

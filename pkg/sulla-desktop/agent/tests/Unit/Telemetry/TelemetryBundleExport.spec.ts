// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PricingCatalog } from '../../../app/Services/ProviderUsage/PricingCatalog';
import type {
  ChatExportRow,
  TelemetryExportRepository,
  TranscriptExportRow,
} from '../../../database/models/TelemetryExportRepository';
import type { SessionCostService } from '../../../services/telemetry/SessionCostService';
import type { SessionSummaryService } from '../../../services/telemetry/SessionSummaryService';
import type { SessionTimelineService } from '../../../services/telemetry/SessionTimelineService';
import { TelemetryCursorCodec } from '../../../services/telemetry/TelemetryCursorCodec';
import type {
  SessionCostReport,
  SessionSummaryReport,
  SessionTimelineEntry,
  TelemetryCoverage,
} from '../../../services/telemetry/TelemetryTypes';
import { TelemetryWalletGuard } from '../../../services/telemetry/TelemetryWalletGuard';
import {
  NodeTelemetryExportFileSystem,
  TelemetryAtomicBundleWriter,
} from '../../../services/telemetry/export/TelemetryAtomicBundleWriter';
import { TelemetryBundleExportService } from '../../../services/telemetry/export/TelemetryBundleExportService';
import { TelemetryExportPathGuard } from '../../../services/telemetry/export/TelemetryExportPathGuard';
import {
  TELEMETRY_BUNDLE_SCHEMA_VERSION,
  type ExportableTelemetryBoundary,
  type TelemetryBundleDocument,
  type TelemetryBundleNdjsonRecord,
  type TelemetryExportFileHandle,
  type TelemetryExportFileSystem,
} from '../../../services/telemetry/export/TelemetryExportTypes';

function makeCoverage(): TelemetryCoverage {
  return {
    complete:        true,
    truncated:       false,
    capsHit:         [],
    scannedRows:     2,
    threadCount:     1,
    threadCap:       500,
    depthCap:        8,
    rowCap:          2_000,
    timedOutSources: [],
    fallbackThreads: [],
    notes:           [],
  };
}

function makeBoundary(overrides: Partial<ExportableTelemetryBoundary> = {}): ExportableTelemetryBoundary {
  const through = '2026-12-17T10:00:00.000000Z';
  return {
    boundaryKind:        'frozen_scope',
    scopeName:           'export-scope-1',
    seedIds:             ['thread-clean'],
    resolvedThreadIds:   ['thread-clean'],
    resolvedJobIds:      ['agent-job-201'],
    canonicalThreadMap:  { 'thread-clean': 'thread-clean', 'conv-alias': 'thread-clean' },
    treeNodes:           [
      {
        threadId:       'thread-clean',
        jobId:          'agent-job-201',
        parentThreadId: null,
        parentJobId:    null,
        agentId:        'codex-sol-worker',
        label:          'Export test session',
        status:         'completed',
        createdAt:      '2026-12-17T09:00:00.000Z',
        finishedAt:     '2026-12-17T09:30:00.000Z',
        depth:          0,
      },
    ],
    through,
    throughTranscriptId: '100',
    throughChatSeq:      '25',
    pricingContext:      {
      ...new PricingCatalog().snapshot(),
      referenceTime: through,
    },
    outcomeInventory:    null,
    coverage:            makeCoverage(),
    ...overrides,
  };
}

function makeSummaryReport(overrides: Partial<SessionSummaryReport> = {}): SessionSummaryReport {
  return {
    boundaryKind:        'frozen_scope',
    scopeName:           'export-scope-1',
    through:             '2026-12-17T10:00:00.000000Z',
    observedStartAt:     '2026-12-17T09:00:00.000Z',
    observedEndAt:       '2026-12-17T09:30:00.000Z',
    seedIds:             ['thread-clean'],
    resolvedThreadCount: 1,
    resolvedJobCount:    1,
    treeNodes:           makeBoundary().treeNodes,
    counts:              {
      threads:          1,
      jobs:             1,
      toolCalls:        2,
      worked:           2,
      failed:           0,
      noResultRecorded: 0,
      resultNotStored:  0,
      messages:         1,
      lifecycleEvents:  1,
    },
    topTools:         [],
    diagnostics:      [],
    cost:             null,
    outcomeInventory: null,
    coverage:         makeCoverage(),
    ...overrides,
  };
}

function makeCostReport(overrides: Partial<SessionCostReport> = {}): SessionCostReport {
  return {
    boundaryKind:         'frozen_scope',
    scopeName:            'export-scope-1',
    through:              '2026-12-17T10:00:00.000000Z',
    pricingReferenceTime: '2026-12-17T10:00:00.000000Z',
    totalCostUsd:         0.0123,
    totalCacheSavingsUsd: 0.001,
    tokens:               {
      inputTokens:      1_000,
      outputTokens:     500,
      cacheReadTokens:  100,
      cacheWriteTokens: 0,
      totalTokens:      1_600,
    },
    pricedCalls:   2,
    unpricedCalls: 0,
    contributors:  [],
    byModel:       [],
    byProvider:    [],
    unitEconomics: null,
    coverage:      makeCoverage(),
    ...overrides,
  };
}

function makeTimelineEntry(index: number, overrides: Partial<SessionTimelineEntry> = {}): SessionTimelineEntry {
  return {
    actionId:          `v1:transcript:${ index }:0:thread-clean`,
    at:                `2026-12-17T09:0${ index }:00.000Z`,
    eventAtMs:         Date.parse(`2026-12-17T09:0${ index }:00.000Z`),
    source:            'transcript',
    sourceRank:        1,
    rowId:             String(index),
    primarySeq:        String(index),
    tieId:             'thread-clean',
    subIndex:          0,
    threadId:          'thread-clean',
    canonicalThreadId: 'thread-clean',
    jobId:             'agent-job-201',
    agentId:           'codex-sol-worker',
    kind:              'tool_call',
    toolName:          'meta/exec',
    callId:            `call-${ index }`,
    outcome:           'worked',
    summary:           `Ran step ${ index }`,
    argsPreview:       null,
    resultPreview:     null,
    durationMs:        120,
    error:             null,
    ...overrides,
  };
}

describe('Epic C · Portable Wallet-Sealed Telemetry Bundle Export (A5, A6, A10)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'sulla-epic-c-export-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  // Story: Export refuses unsafe destinations (.atel/, .git/, system/vault/container-mount paths, existing files, symlinks, unwritable dirs) while allowing normal host paths and macOS tmp roots
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A5, A10 + Break-it Charter)
  // Catches: Clobbering existing files, writing .atel/ into git repos, symlink escape, or blocking valid /tmp or /private/tmp paths
  it('A5 & A10: TelemetryExportPathGuard blocks forbidden paths, .atel/ in git repos, symlinks, existing files, and unwritable dirs while allowing clean paths', async () => {
    const fakeHome = path.join(tmpDir, 'home');
    const fakeSullaHome = path.join(tmpDir, 'custom-sulla');
    const gitRepoDir = path.join(tmpDir, 'repo');
    const atelDir = path.join(gitRepoDir, '.atel');
    const symlinkToAtel = path.join(tmpDir, 'sneaky-link');
    const existingFile = path.join(tmpDir, 'existing.json');
    const danglingLink = path.join(tmpDir, 'dangling.json');
    await mkdir(path.join(gitRepoDir, '.git'), { recursive: true });
    await mkdir(atelDir, { recursive: true });
    await mkdir(fakeHome, { recursive: true });
    await mkdir(fakeSullaHome, { recursive: true });
    await writeFile(existingFile, '{"keep":"original"}\n', 'utf8');
    await symlink(atelDir, symlinkToAtel);
    await symlink(path.join(tmpDir, 'nonexistent-target.json'), danglingLink);

    const guard = new TelemetryExportPathGuard(
      new NodeTelemetryExportFileSystem(),
      new TelemetryWalletGuard(),
      { homeDir: fakeHome, sullaHome: fakeSullaHome },
    );

    const rejectedCases: Array<{ raw: string; expectedCode: string }> = [
      { raw: 'relative/bundle.json', expectedCode: 'EXPORT_PATH_INVALID' },
      { raw: `${ tmpDir }/`, expectedCode: 'EXPORT_PATH_INVALID' },
      { raw: '/', expectedCode: 'EXPORT_PATH_INVALID' },
      { raw: `${ tmpDir }/bad\u0000name.json`, expectedCode: 'EXPORT_PATH_INVALID' },
      { raw: path.join(gitRepoDir, '.atel', 'bundle.json'), expectedCode: 'EXPORT_PATH_FORBIDDEN' },
      { raw: path.join(gitRepoDir, '.ATEL', 'bundle.json'), expectedCode: 'EXPORT_PATH_FORBIDDEN' },
      { raw: `${ gitRepoDir }/.atel/../bundle.json`, expectedCode: 'EXPORT_PATH_FORBIDDEN' },
      { raw: path.join(symlinkToAtel, 'escaped.json'), expectedCode: 'EXPORT_PATH_FORBIDDEN' },
      { raw: path.join(gitRepoDir, '.git', 'bundle.json'), expectedCode: 'EXPORT_PATH_FORBIDDEN' },
      { raw: '/etc/sulla-bundle.json', expectedCode: 'EXPORT_PATH_FORBIDDEN' },
      { raw: '/mnt/sulla-files/bundle.json', expectedCode: 'EXPORT_PATH_FORBIDDEN' },
      { raw: path.join(fakeHome, '.sulla', 'bundle.json'), expectedCode: 'EXPORT_PATH_FORBIDDEN' },
      { raw: path.join(fakeSullaHome, 'bundle.json'), expectedCode: 'EXPORT_PATH_FORBIDDEN' },
      { raw: path.join(tmpDir, 'http://127.0.0.1:4777/wallet.json'), expectedCode: 'EXPORT_PATH_FORBIDDEN' },
      { raw: path.join(tmpDir, 'missing-dir', 'bundle.json'), expectedCode: 'EXPORT_DIR_NOT_FOUND' },
      { raw: existingFile, expectedCode: 'EXPORT_FILE_EXISTS' },
      { raw: danglingLink, expectedCode: 'EXPORT_SYMLINK_FORBIDDEN' },
    ];

    for (const { raw, expectedCode } of rejectedCases) {
      const res = await guard.validateAndResolve(raw);
      expect(res.ok, `${ raw } should be rejected`).toBe(false);
      if (!res.ok) {
        expect(res.error.code, `${ raw } error code`).toBe(expectedCode);
      }
    }

    // Unwritable directory (exercise via injectable FS so test works even when container runs as root).
    const unwritableFs: TelemetryExportFileSystem = {
      stat:           async () => ({ isDirectory: true, isFile: false, isSymbolicLink: false }),
      lstat:          async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      realpath:       async p => p,
      accessWritable: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
      openExclusive:  async () => { throw new Error('must not open'); },
      link:           async () => { throw new Error('must not link'); },
      unlink:         async () => { throw new Error('must not unlink'); },
    };
    const unwritableGuard = new TelemetryExportPathGuard(unwritableFs);
    const unwritableRes = await unwritableGuard.validateAndResolve('/tmp/readonly-dir/bundle.json');
    expect(unwritableRes.ok).toBe(false);
    if (!unwritableRes.ok) {
      expect(unwritableRes.error.code).toBe('EXPORT_DIR_NOT_WRITABLE');
    }

    // Also test real chmod(0o555) directory when not running as root.
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const roDir = path.join(tmpDir, 'ro-dir');
      await mkdir(roDir, { mode: 0o555 });
      try {
        const roRes = await guard.validateAndResolve(path.join(roDir, 'bundle.json'));
        expect(roRes.ok).toBe(false);
        if (!roRes.ok) expect(roRes.error.code).toBe('EXPORT_DIR_NOT_WRITABLE');
      } finally {
        await chmod(roDir, 0o755);
      }
    }

    // Valid new file under tmpDir, ordinary file inside a git repo (MF-6/SF-2: only .atel/ and .git/ segments are blocked),
    // and macOS /private/tmp & /private/var/folders must pass.
    const validReal = await guard.validateAndResolve(path.join(tmpDir, 'clean-bundle.json'));
    expect(validReal.ok).toBe(true);
    const validInRepo = await guard.validateAndResolve(path.join(gitRepoDir, 'bundle.json'));
    expect(validInRepo.ok).toBe(true);

    const macFs: TelemetryExportFileSystem = {
      stat:           async () => ({ isDirectory: true, isFile: false, isSymbolicLink: false }),
      lstat:          async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      realpath:       async p => p,
      accessWritable: async () => undefined,
      openExclusive:  async () => { throw new Error('unused'); },
      link:           async () => undefined,
      unlink:         async () => undefined,
    };
    const macGuard = new TelemetryExportPathGuard(macFs);
    expect((await macGuard.validateAndResolve('/private/tmp/sulla-export.json')).ok).toBe(true);
    expect((await macGuard.validateAndResolve('/private/var/folders/ab/cd/T/sulla-export.ndjson')).ok).toBe(true);
  });

  // Story: Atomic bundle writes never overwrite an existing file and never leave temp files behind, including on filesystems without hard-link support
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A5)
  // Catches: Clobbering an existing file on race, leaking staging .tmp files, or failing when link() returns EXDEV/ENOSYS
  it('A5: TelemetryAtomicBundleWriter refuses overwrite without modifying existing bytes and falls back cleanly on EXDEV', async () => {
    const writer = new TelemetryAtomicBundleWriter();
    const targetPath = path.join(tmpDir, 'atomic-out.json');
    const resolved = {
      rawPath:       targetPath,
      lexicalTarget: targetPath,
      realParentDir: tmpDir,
      realTarget:    targetPath,
      basename:      'atomic-out.json',
    };

    const first = await writer.writeExclusive(resolved, '{"v":1}\n');
    expect(first.ok).toBe(true);
    expect(await readFile(targetPath, 'utf8')).toBe('{"v":1}\n');

    // Second write to the same target must refuse and leave original bytes intact with zero .tmp files left.
    const second = await writer.writeExclusive(resolved, '{"v":2}\n');
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('EXPORT_FILE_EXISTS');
    }
    expect(await readFile(targetPath, 'utf8')).toBe('{"v":1}\n');
    const entriesAfter = await readdir(tmpDir);
    expect(entriesAfter.filter(name => name.endsWith('.tmp'))).toEqual([]);

    // Exercise direct O_EXCL fallback when link() returns EXDEV.
    const writtenFiles = new Map<string, string>();
    const fakeFs: TelemetryExportFileSystem = {
      stat:           async () => ({ isDirectory: true, isFile: false, isSymbolicLink: false }),
      lstat:          async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      realpath:       async p => p,
      accessWritable: async () => undefined,
      openExclusive:  async (target): Promise<TelemetryExportFileHandle> => {
        if (writtenFiles.has(target)) {
          throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
        }
        let buf = '';
        writtenFiles.set(target, '');
        return {
          writeAll: async content => {
            const text = typeof content === 'string' ? content : Buffer.from(content).toString('utf8');
            buf += text;
            writtenFiles.set(target, buf);
            return Buffer.byteLength(text, 'utf8');
          },
          datasync: async () => undefined,
          close:    async () => undefined,
        };
      },
      link: async () => {
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
      },
      unlink: async target => {
        writtenFiles.delete(target);
      },
    };

    const fallbackWriter = new TelemetryAtomicBundleWriter(fakeFs, () => 'fixed-id');
    const fallbackTarget = {
      rawPath:       '/virtual/fallback.json',
      lexicalTarget: '/virtual/fallback.json',
      realParentDir: '/virtual',
      realTarget:    '/virtual/fallback.json',
      basename:      'fallback.json',
    };
    const fbOk = await fallbackWriter.writeExclusive(fallbackTarget, '{"fallback":true}\n');
    expect(fbOk.ok).toBe(true);
    expect(writtenFiles.get('/virtual/fallback.json')).toBe('{"fallback":true}\n');
    expect(writtenFiles.size).toBe(1);
  });

  // Story: Exporting a frozen scope writes complete self-contained JSON or NDJSON bundles with verified SHA-256 digests, full paginated timelines, and no-overwrite safety
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A5)
  // Catches: Truncated single-page timelines, missing bundle sections, digest mismatch, or overwriting existing bundles
  it('A5: exports complete JSON and NDJSON bundles with multi-page timelines, valid SHA-256 contentDigest, and refuses re-export overwrite', async () => {
    const cursorCodec = new TelemetryCursorCodec();
    const entry1 = makeTimelineEntry(1);
    const entry2 = makeTimelineEntry(2);
    const cursorAfter1 = cursorCodec.encodeCursor({
      v:          1,
      eventAtMs:  entry1.eventAtMs,
      sourceRank: entry1.sourceRank,
      primarySeq: entry1.primarySeq,
      tieId:      entry1.tieId,
      subIndex:   entry1.subIndex,
    });

    const timelineServiceStub: Pick<SessionTimelineService, 'readTimeline'> = {
      readTimeline: vi.fn(async (_boundary, opts) => {
        if (!opts?.afterCursor) {
          return {
            boundaryKind: 'frozen_scope' as const,
            scopeName:    'export-scope-1',
            through:      '2026-12-17T10:00:00.000000Z',
            entries:      [entry1],
            limit:        1,
            hasMore:      true,
            nextAfter:    cursorAfter1,
            nextCursor:   cursorAfter1,
            coverage:     makeCoverage(),
          };
        }
        return {
          boundaryKind: 'frozen_scope' as const,
          scopeName:    'export-scope-1',
          through:      '2026-12-17T10:00:00.000000Z',
          entries:      [entry2],
          limit:        1,
          hasMore:      false,
          nextAfter:    null,
          nextCursor:   null,
          coverage:     makeCoverage(),
        };
      }),
    };

    const transcriptRows: TranscriptExportRow[] = [
      {
        rowId:         '10',
        threadId:      'thread-clean',
        jobId:         'agent-job-201',
        taskIndex:     0,
        agentId:       'codex-sol-worker',
        provider:      'anthropic',
        model:         'claude-sonnet-4-5-20250929',
        eventType:     'tool_call',
        role:          'assistant',
        at:            '2026-12-17T09:01:00.000Z',
        rawEvent:      { type: 'tool_call', toolCallId: 'call-1', tool: 'meta/exec' },
        rawEventError: null,
      },
      {
        rowId:         '11',
        threadId:      'thread-clean',
        jobId:         'agent-job-201',
        taskIndex:     0,
        agentId:       'codex-sol-worker',
        provider:      'anthropic',
        model:         'claude-sonnet-4-5-20250929',
        eventType:     'prompt_snapshot',
        role:          null,
        at:            '2026-12-17T09:02:00.000Z',
        rawEvent:      {
          type: 'prompt_snapshot', snapshotId: 'cli-prompt-1', snapshotSource: 'cli_event_prompt',
          snapshotField: 'prompt', payload: { prompt: 'synthetic prompt kept in one snapshot row' },
        },
        rawEventError: null,
      },
      {
        rowId:         '12',
        threadId:      'thread-clean',
        jobId:         'agent-job-201',
        taskIndex:     0,
        agentId:       'codex-sol-worker',
        provider:      'anthropic',
        model:         'claude-sonnet-4-5-20250929',
        eventType:     'cli_event',
        role:          null,
        at:            '2026-12-17T09:02:01.000Z',
        rawEvent:      {
          type: 'cli_event', direction: 'prompt', promptRef: 'cli-prompt-1',
          promptFieldRefs: { prompt: 'cli-prompt-1' }, event: { type: 'prompt', sequence: 2 },
        },
        rawEventError: null,
      },
    ];
    const chatRows: ChatExportRow[] = [
      {
        messageId:          'msg-1',
        seq:                '5',
        conversationId:     'conv-alias',
        threadId:           'thread-clean',
        transcriptThreadId: 'thread-clean',
        agentId:            'codex-sol-worker',
        role:               'user',
        kind:               'user',
        at:                 '2026-12-17T09:00:00.000Z',
        content:            'Run telemetry check',
        toolName:           null,
        callId:             null,
        toolCalls:          null,
        callJson:           null,
        toolResult:         null,
        toolResultMasked:   false,
        model:              null,
        status:             'complete',
      },
    ];

    const exportRepoStub: Pick<
      TelemetryExportRepository,
      'fetchWalletCallIds' | 'fetchTranscriptExportRows' | 'fetchChatExportRows'
    > = {
      fetchWalletCallIds:        vi.fn(async () => ({ map: new Map<string, ReadonlySet<string>>(), timedOut: false })),
      fetchTranscriptExportRows: vi.fn(async () => ({ rows: transcriptRows, scannedRows: 3, pagesRead: 1, rowCapHit: false, timedOut: false })),
      fetchChatExportRows:       vi.fn(async () => ({ rows: chatRows, scannedRows: 1, pagesRead: 1, rowCapHit: false, timedOut: false })),
    };

    const service = new TelemetryBundleExportService(
      { buildSummary: async () => makeSummaryReport() } as unknown as SessionSummaryService,
      { readCost: async () => makeCostReport() } as unknown as SessionCostService,
      timelineServiceStub as unknown as SessionTimelineService,
      exportRepoStub as unknown as TelemetryExportRepository,
      new TelemetryExportPathGuard(),
      new TelemetryAtomicBundleWriter(),
      new TelemetryWalletGuard(),
      cursorCodec,
      () => new Date('2026-12-17T10:05:00.000Z'),
    );

    const jsonOutPath = path.join(tmpDir, 'bundle.json');
    const jsonRes = await service.exportBundle(
      makeBoundary(),
      { outputPath: jsonOutPath, format: 'json' },
      { scopeName: 'export-scope-1', through: '2026-12-17T10:00:00.000000Z' },
    );

    expect(jsonRes.ok).toBe(true);
    if (!jsonRes.ok) return;
    expect(jsonRes.data.schemaVersion).toBe(TELEMETRY_BUNDLE_SCHEMA_VERSION);
    expect(jsonRes.data.format).toBe('json');
    expect(jsonRes.data.counts.timelineEntries).toBe(2);
    expect(jsonRes.data.counts.transcriptEntries).toBe(2);
    expect(jsonRes.data.counts.chatEntries).toBe(1);
    expect(jsonRes.data.contentDigest).toMatch(/^sha256:[a-f0-9]{64}$/);

    const rawJsonBytes = await readFile(jsonOutPath, 'utf8');
    const parsedDoc = JSON.parse(rawJsonBytes) as TelemetryBundleDocument;
    expect(parsedDoc.schemaVersion).toBe(TELEMETRY_BUNDLE_SCHEMA_VERSION);
    expect(parsedDoc.contentDigest).toBe(jsonRes.data.contentDigest);
    expect(parsedDoc.timeline.map(e => e.actionId)).toEqual([entry1.actionId, entry2.actionId]);
    expect(parsedDoc.transcriptEntries.map(entry => entry.eventType)).toEqual(['tool_call', 'cli_event']);
    expect(parsedDoc.transcriptEntries[1].rawEvent).toMatchObject({
      event: { type: 'prompt', sequence: 2, prompt: 'synthetic prompt kept in one snapshot row' },
    });
    expect(parsedDoc.summary.cost?.totalCostUsd).toBe(0.0123);

    // Re-export to same JSON path refuses without overwriting.
    const overwriteAttempt = await service.exportBundle(makeBoundary(), { outputPath: jsonOutPath, format: 'json' });
    expect(overwriteAttempt.ok).toBe(false);
    if (!overwriteAttempt.ok) {
      expect(overwriteAttempt.error.code).toBe('EXPORT_FILE_EXISTS');
    }
    expect(await readFile(jsonOutPath, 'utf8')).toBe(rawJsonBytes);

    // Streaming NDJSON export emits header..footer with verifiable SHA-256 over body lines.
    const ndjsonOutPath = path.join(tmpDir, 'bundle.ndjson');
    const ndjsonRes = await service.exportBundle(
      makeBoundary(),
      { outputPath: ndjsonOutPath, format: 'ndjson' },
      { scopeName: 'export-scope-1', through: '2026-12-17T10:00:00.000000Z' },
    );
    expect(ndjsonRes.ok).toBe(true);
    if (!ndjsonRes.ok) return;

    const rawNdjson = await readFile(ndjsonOutPath, 'utf8');
    const rawLines = rawNdjson.split('\n').filter(Boolean);
    const records = rawLines.map(line => JSON.parse(line) as TelemetryBundleNdjsonRecord);
    expect(records[0].recordType).toBe('header');
    expect(records[1].recordType).toBe('summary');
    expect(records[2].recordType).toBe('cost');
    expect(records.filter(r => r.recordType === 'timeline_entry')).toHaveLength(2);
    expect(records.filter(r => r.recordType === 'transcript_entry')).toHaveLength(2);
    expect(records.filter(r => r.recordType === 'chat_entry')).toHaveLength(1);
    const footer = records[records.length - 1];
    expect(footer.recordType).toBe('footer');
    if (footer.recordType === 'footer') {
      const bodyWithNewlines = rawLines.slice(0, -1).map(l => `${ l }\n`).join('');
      const expectedDigest = `sha256:${ createHash('sha256').update(bodyWithNewlines, 'utf8').digest('hex') }`;
      expect(footer.contentDigest).toBe(expectedDigest);
      expect(ndjsonRes.data.contentDigest).toBe(expectedDigest);
    }

    // maxBundleBytes cap fails cleanly with zero bytes written to disk.
    const cappedPath = path.join(tmpDir, 'too-small.json');
    const cappedRes = await service.exportBundle(makeBoundary(), {
      outputPath:     cappedPath,
      format:         'json',
      maxBundleBytes: 64,
    });
    expect(cappedRes.ok).toBe(false);
    if (!cappedRes.ok) {
      expect(cappedRes.error.code).toBe('EXPORT_WRITE_FAILED');
    }
    await expect(lstat(cappedPath)).rejects.toThrow();
  });

  // Story: Wallet-excluded conversations, call IDs, and leaked payloads never appear in exported bundles, and any leak fails closed with zero bytes written to disk
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A6 + Break-it Charter)
  // Catches: Wallet rows surviving into JSON/NDJSON exports, alias-linked wallet call IDs leaking, or partial file written before leak detection
  it('A6: strips wallet rows/call IDs (including aliased wallet_call_ids per MF-2) from exported bundles and writes zero bytes to disk if any leak reaches serialized output', async () => {
    const cleanEntry = makeTimelineEntry(1);
    const walletEntry = makeTimelineEntry(2, {
      callId:      'opaque-call-99',
      argsPreview: 'GET http://127.0.0.1:4777/balances',
    });

    const exportRepoStub: Pick<
      TelemetryExportRepository,
      'fetchWalletCallIds' | 'fetchTranscriptExportRows' | 'fetchChatExportRows'
    > = {
      // MF-2: opaque-call-99 is recorded ONLY under alias 'conv-alias' (no wallet keywords in callId or payload)
      // and must propagate via buildCanonicalWalletMap to strip transcript rows on canonical 'thread-clean'.
      fetchWalletCallIds: vi.fn(async () => ({
        map:      new Map<string, ReadonlySet<string>>([['conv-alias', new Set(['opaque-call-99'])]]),
        timedOut: false,
      })),
      fetchTranscriptExportRows: vi.fn(async () => ({
        rows: [
          {
            rowId:         '10',
            threadId:      'thread-clean',
            jobId:         'agent-job-201',
            taskIndex:     0,
            agentId:       'codex-sol-worker',
            provider:      'anthropic',
            model:         'claude-sonnet-4-5-20250929',
            eventType:     'tool_call',
            role:          'assistant',
            at:            '2026-12-17T09:01:00.000Z',
            rawEvent:      { type: 'tool_call', toolCallId: 'call-1', tool: 'meta/exec' },
            rawEventError: null,
          },
          {
            rowId:         '11',
            threadId:      'thread-clean',
            jobId:         'agent-job-201',
            taskIndex:     0,
            agentId:       'codex-sol-worker',
            provider:      'anthropic',
            model:         'claude-sonnet-4-5-20250929',
            eventType:     'tool_call',
            role:          'assistant',
            at:            '2026-12-17T09:02:00.000Z',
            rawEvent:      { type: 'tool_call', toolCallId: 'call-secret', url: 'http://localhost:4777/sign' },
            rawEventError: null,
          },
          {
            rowId:         '12',
            threadId:      'thread-clean',
            jobId:         'agent-job-201',
            taskIndex:     0,
            agentId:       'codex-sol-worker',
            provider:      'anthropic',
            model:         'claude-sonnet-4-5-20250929',
            eventType:     'tool_call',
            role:          'assistant',
            at:            '2026-12-17T09:03:00.000Z',
            rawEvent:      { type: 'tool_call', toolCallId: 'opaque-call-99', tool: 'meta/exec', args: { command: 'echo ALIASED_TRANSCRIPT_OPAQUE_SECRET' } },
            rawEventError: null,
          },
        ],
        scannedRows: 3,
        pagesRead:   1,
        rowCapHit:   false,
        timedOut:    false,
      })),
      fetchChatExportRows: vi.fn(async () => ({
        rows: [
          {
            messageId:          'msg-clean',
            seq:                '5',
            conversationId:     'conv-alias',
            threadId:           'thread-clean',
            transcriptThreadId: 'thread-clean',
            agentId:            'codex-sol-worker',
            role:               'assistant',
            kind:               'sulla',
            at:                 '2026-12-17T09:00:00.000Z',
            content:            'Safe response',
            toolName:           null,
            callId:             null,
            toolCalls:          null,
            callJson:           null,
            toolResult:         null,
            toolResultMasked:   false,
            model:              null,
            status:             'complete',
          },
          {
            messageId:          'msg-opaque-call-id',
            seq:                '6',
            conversationId:     'conv-alias',
            threadId:           'thread-clean',
            transcriptThreadId: 'thread-clean',
            agentId:            'codex-sol-worker',
            role:               'tool',
            kind:               'tool',
            at:                 '2026-12-17T09:02:00.000Z',
            content:            'Secret opaque balance payload',
            toolName:           'meta/exec',
            callId:             'tool_opaque-call-99',
            toolCalls:          null,
            callJson:           null,
            toolResult:         { balance: '999 ETH' },
            toolResultMasked:   false,
            model:              null,
            status:             'complete',
          },
        ],
        scannedRows: 2,
        pagesRead:   1,
        rowCapHit:   false,
        timedOut:    false,
      })),
    };

    const service = new TelemetryBundleExportService(
      { buildSummary: async () => makeSummaryReport() } as unknown as SessionSummaryService,
      { readCost: async () => makeCostReport() } as unknown as SessionCostService,
      {
        readTimeline: async () => ({
          boundaryKind: 'frozen_scope' as const,
          scopeName:    'export-scope-1',
          through:      '2026-12-17T10:00:00.000000Z',
          entries:      [cleanEntry, walletEntry],
          limit:        50,
          hasMore:      false,
          nextAfter:    null,
          nextCursor:   null,
          coverage:     makeCoverage(),
        }),
      } as unknown as SessionTimelineService,
      exportRepoStub as unknown as TelemetryExportRepository,
    );

    const safeOutPath = path.join(tmpDir, 'wallet-sealed.json');
    const safeRes = await service.exportBundle(makeBoundary(), { outputPath: safeOutPath, format: 'json' });
    expect(safeRes.ok).toBe(true);
    const writtenText = await readFile(safeOutPath, 'utf8');
    expect(writtenText).not.toContain('4777');
    expect(writtenText).not.toContain('opaque-call-99');
    expect(writtenText).not.toContain('999 ETH');
    expect(writtenText).not.toContain('ALIASED_TRANSCRIPT_OPAQUE_SECRET');
    expect(writtenText).not.toContain('Secret opaque balance payload');
    const parsed = JSON.parse(writtenText) as TelemetryBundleDocument;
    expect(parsed.timeline).toHaveLength(1);
    expect(parsed.transcriptEntries).toHaveLength(1);
    expect(parsed.chatEntries).toHaveLength(1);

    // If a leak slips into scopeManifest or summary, fail closed with ZERO bytes on disk.
    const leakedOutPath = path.join(tmpDir, 'must-never-exist.json');
    const leakedRes = await service.exportBundle(
      makeBoundary(),
      { outputPath: leakedOutPath, format: 'json' },
      { leakedNote: 'http://127.0.0.1:4777/seed' },
    );
    expect(leakedRes.ok).toBe(false);
    if (!leakedRes.ok) {
      expect(leakedRes.error.code).toBe('NOT_FOUND');
      expect(leakedRes.error.message).not.toContain('4777');
    }
    await expect(lstat(leakedOutPath)).rejects.toThrow();
  });
});

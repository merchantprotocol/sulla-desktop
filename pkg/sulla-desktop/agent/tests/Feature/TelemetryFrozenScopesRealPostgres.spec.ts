// Diagnostic selection only: verify the slow-backend epic failures against main.
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { seedBuiltinSkills } from '../../builtinSkills/seedBuiltinSkills';
import { FrozenScopeRepository } from '../../database/models/FrozenScopeRepository';
import { SessionCostRepository } from '../../database/models/SessionCostRepository';
import { SessionTelemetryRepository } from '../../database/models/SessionTelemetryRepository';
import { TelemetryExportRepository } from '../../database/models/TelemetryExportRepository';
import { TelemetryScopeRepository } from '../../database/models/TelemetryScopeRepository';
import { FrozenScopeNameValidator } from '../../services/telemetry/FrozenScopeNameValidator';
import { FrozenScopeService } from '../../services/telemetry/FrozenScopeService';
import { OutcomeInventoryService } from '../../services/telemetry/OutcomeInventoryService';
import { SessionActionDetailService } from '../../services/telemetry/SessionActionDetailService';
import { SessionCostService } from '../../services/telemetry/SessionCostService';
import { SessionSummaryService } from '../../services/telemetry/SessionSummaryService';
import { SessionTelemetryFacade } from '../../services/telemetry/SessionTelemetryFacade';
import { SessionTimelineService } from '../../services/telemetry/SessionTimelineService';
import { TelemetryRequestValidator } from '../../services/telemetry/TelemetryRequestValidator';
import { TelemetryScopeResolver } from '../../services/telemetry/TelemetryScopeResolver';
import type {
  FrozenScopeManifest,
  SessionCostReport,
  SessionSummaryReport,
  SessionTimelineReport,
} from '../../services/telemetry/TelemetryTypes';
import { TelemetryWalletGuard } from '../../services/telemetry/TelemetryWalletGuard';
import { TelemetryBundleExportService } from '../../services/telemetry/export/TelemetryBundleExportService';
import {
  TELEMETRY_BUNDLE_SCHEMA_VERSION,
  type TelemetryBundleDocument,
  type TelemetryBundleNdjsonRecord,
  type TelemetryExportSummary,
} from '../../services/telemetry/export/TelemetryExportTypes';
import { metaToolManifests } from '../../tools/meta/manifests';
import { RecallConversationsWorker } from '../../tools/meta/recall_conversations';
import { toolDecisionPort, type ToolDecisionPort } from '../../tools/toolDecisionPort';
import { LocalUseCaseChangeNotifier, UseCaseSuggestionIndex } from '../../useCases/UseCaseSuggestionIndex';
import {
  PostgresUseCaseCatalogSource,
  type SuggestionSqlClient,
} from '../../useCases/repositories/PostgresUseCaseCatalogSource';
import { TestDatabase } from '../Support/TestDatabase';

vi.mock('electron', () => ({
  app:         { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
  safeStorage: {},
}));

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

/**
 * Thin adapter exposing `query` and `withStatementTimeout` over `TestDatabase`
 * so all real Postgres telemetry repositories execute against our isolated schema.
 */
class IsolatedTelemetryDatabase {
  constructor(private readonly database: TestDatabase) {}

  async query<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.database.query<T & Record<string, unknown>>(sql, params);
  }

  async withStatementTimeout<T>(_timeoutMs: number, callback: () => Promise<T>): Promise<T> {
    return callback();
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function makeRawLine(event: unknown): string {
  return Buffer.from(JSON.stringify(event), 'utf8').toString('base64');
}

// Why real Postgres is required here (per unit-testing-rules):
// These tests verify real SQL watermark predicates (<= through, <= throughTranscriptId, <= throughChatSeq),
// Postgres unique constraint 23505 immutability, soft-delete retention (deleted_at > through),
// CASE WHEN guards on invalid JSON timestamps inside tool_result, SQL crypto-wallet seals with
// wallet_call_ids and conversation_id aliasing, and PostgresUseCaseCatalogSource JSONB queries.
dbDescribe('Epic C · Frozen Scopes, Bundle Export & Explicit-Only Skills (Real Postgres)', () => {
  const database = new TestDatabase();
  let previousDecisionPort: ToolDecisionPort;
  let worker: RecallConversationsWorker;
  let tmpDir: string;

  beforeAll(async () => {
    previousDecisionPort = toolDecisionPort.resolve();
    toolDecisionPort.register({
      requiresApproval: async () => false,
      request:          async () => {
        throw new Error('Unexpected approval request in Postgres feature spec');
      },
    });

    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'sulla-epic-c-pg-'));
    await database.initialize();
    process.env.SULLA_DATABASE_URL = database.appUrl();
    process.env.PGOPTIONS = `-csearch_path=${ database.schema },public`;
    process.env.SULLA_DATABASE_POOL_MAX = '1';

    const { postgresClient } = await import('../../database/PostgresClient');
    await postgresClient.initialize();
    await postgresClient.query(`SET search_path TO "${ database.schema }", public`);

    const dbAdapter = new IsolatedTelemetryDatabase(database);
    const walletGuard = new TelemetryWalletGuard();
    const scopeRepo = new TelemetryScopeRepository(dbAdapter as never);
    const telemetryRepo = new SessionTelemetryRepository(dbAdapter as never);
    const costRepo = new SessionCostRepository(dbAdapter as never);
    const frozenRepo = new FrozenScopeRepository(dbAdapter as never);
    const exportRepo = new TelemetryExportRepository(dbAdapter as never);

    const scopeResolver = new TelemetryScopeResolver(scopeRepo, walletGuard);
    const costService = new SessionCostService(costRepo, walletGuard);
    const summaryService = new SessionSummaryService(telemetryRepo, undefined, walletGuard, costService);
    const timelineService = new SessionTimelineService(telemetryRepo, undefined, undefined, walletGuard);
    const actionDetailService = new SessionActionDetailService(telemetryRepo, undefined, undefined, undefined, walletGuard);
    const outcomeService = new OutcomeInventoryService();
    const requestValidator = new TelemetryRequestValidator();
    const frozenScopeService = new FrozenScopeService(
      frozenRepo,
      new FrozenScopeNameValidator(walletGuard),
      scopeResolver,
      costRepo,
      walletGuard,
      outcomeService,
      requestValidator,
    );
    const exportService = new TelemetryBundleExportService(
      summaryService,
      costService,
      timelineService,
      exportRepo,
      undefined,
      undefined,
      walletGuard,
    );
    const facade = new SessionTelemetryFacade(
      requestValidator,
      outcomeService,
      scopeResolver,
      costService,
      summaryService,
      timelineService,
      actionDetailService,
      walletGuard,
      frozenScopeService,
      { frozenScopeService, bundleExportService: exportService },
    );

    const manifest = metaToolManifests.find(m => m.name === 'recall_conversations');
    if (!manifest) throw new Error('recall_conversations manifest missing');
    worker = new RecallConversationsWorker(undefined, undefined, undefined, facade);
    worker.name = manifest.name;
    worker.description = manifest.description;
    worker.schemaDef = manifest.schemaDef;
    worker.metadata = { category: manifest.category, operationTypes: manifest.operationTypes };
  }, 60_000);

  afterAll(async () => {
    toolDecisionPort.register(previousDecisionPort);
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
    await database.dispose();
  });

  async function callRecall<T = any>(input: Record<string, unknown>): Promise<{ success: boolean; body: T }> {
    const res = await worker.call(input);
    const body = JSON.parse(String(res.result ?? '{}')) as T;
    return { success: res.success, body };
  }

  // Story: Frozen scopes persist immutably in Postgres, reject duplicates, isolate reports from post-freeze writes/deletes/settings/file edits, and stay bit-for-bit stable
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A1, A2, A3, A4)
  // Catches: Post-watermark transcripts/chat/child jobs leaking into frozen reports, soft-deleted rows disappearing, post-freeze tool_result mutations leaking, invalid JSON dates crashing Postgres casts, or live sulla_settings/outcomesFile altering frozen totals
  it('A1, A2, A3, A4: freezes an immutable scope in Postgres, rejects duplicates, and guarantees zero post-watermark leakage across summary, timeline, cost, and action', async () => {
    const suffix = randomUUID().slice(0, 8);
    const rootThread = `epic-c-root-${ suffix }`;
    const childThread = `epic-c-child-${ suffix }`;
    const fallbackThread = `epic-c-fallback-${ suffix }`;
    const childJobId = `agent-job-pre-${ suffix }`;
    const scopeName = `epic-c-a3-scope-${ suffix }`;

    // Seed pre-freeze conversations, child job, transcript tool call + CLI usage, chat tool row, and fallback settings row.
    await database.query(
      `INSERT INTO conversation_history (id, thread_id, type, title, status, message_count, created_at, last_active_at)
       VALUES
         ($1, $1, 'chat', 'Epic C root session', 'active', 2, NOW() - INTERVAL '20 minutes', NOW() - INTERVAL '10 minutes'),
         ($2, $2, 'chat', 'Epic C child worker', 'closed', 0, NOW() - INTERVAL '15 minutes', NOW() - INTERVAL '11 minutes'),
         ($3, $3, 'chat', 'Epic C fallback thread', 'active', 1, NOW() - INTERVAL '18 minutes', NOW() - INTERVAL '12 minutes')`,
      [rootThread, childThread, fallbackThread],
    );

    const jobTasksJson = JSON.stringify([
      {
        status:     'completed',
        threadId:   childThread,
        agentId:    'codex-sol-worker',
        label:      'Pre-freeze worker',
        visibility: 'hidden',
        startedAt:  Date.now() - 15 * 60_000,
        finishedAt: Date.now() - 11 * 60_000,
      },
    ]);
    await database.query(
      `INSERT INTO agent_jobs (job_id, status, task_count, tasks, results, parent_thread_id, created_at, finished_at)
       VALUES ($1, 'completed', 1, $2::jsonb, $2::jsonb, $3, NOW() - INTERVAL '15 minutes', NOW() - INTERVAL '11 minutes')`,
      [childJobId, jobTasksJson, rootThread],
    );

    const preToolCallEvent = {
      type:       'tool_call',
      toolCallId: `call-pre-${ suffix }`,
      tool:       'meta/exec',
      args:       { command: 'echo pre-freeze' },
    };
    const preToolResultEvent = {
      type:       'tool_result',
      toolCallId: `call-pre-${ suffix }`,
      ok:         true,
      output:     'pre-freeze-ok',
    };
    const preCliUsageEvent = {
      type:     'cli_event',
      provider: 'anthropic',
      model:    'claude-sonnet-4-5-20250929',
      event:    {
        type:  'result',
        model: 'claude-sonnet-4-5-20250929',
        usage: {
          input_tokens:                1_000,
          output_tokens:               500,
          cache_read_input_tokens:     200,
          cache_creation_input_tokens: 0,
        },
      },
    };

    await database.query(
      `INSERT INTO agent_transcript_messages
         (thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role, job_id, task_index, agent_id, model, provider, raw_event, raw_line)
       VALUES
         ($1, 'f1', 1, $2, NOW() - INTERVAL '14 minutes', 'tool_call', 'assistant', $4, 0, 'codex-sol-worker', 'claude-sonnet-4-5-20250929', 'anthropic', $5::jsonb, $6),
         ($1, 'f1', 2, $3, NOW() - INTERVAL '13 minutes', 'tool_result', 'tool', $4, 0, 'codex-sol-worker', 'claude-sonnet-4-5-20250929', 'anthropic', $7::jsonb, $8),
         ($1, 'f1', 3, $9, NOW() - INTERVAL '12 minutes', 'cli_event', 'assistant', $4, 0, 'codex-sol-worker', 'claude-sonnet-4-5-20250929', 'anthropic', $10::jsonb, $11)`,
      [
        childThread,
        sha256Hex(`1-${ suffix }`),
        sha256Hex(`2-${ suffix }`),
        childJobId,
        JSON.stringify(preToolCallEvent),
        makeRawLine(preToolCallEvent),
        JSON.stringify(preToolResultEvent),
        makeRawLine(preToolResultEvent),
        sha256Hex(`3-${ suffix }`),
        JSON.stringify(preCliUsageEvent),
        makeRawLine(preCliUsageEvent),
      ],
    );

    const preSoftDeleteMsgId = `msg-pre-softdel-${ suffix }`;
    const preToolChatMsgId = `msg-pre-chattool-${ suffix }`;
    const preYearZeroToolMsgId = `msg-pre-yr0-${ suffix }`;
    const preBadTzToolMsgId = `msg-pre-tz16-${ suffix }`;
    await database.query(
      `INSERT INTO conversation_messages
         (id, conversation_id, role, kind, content, tool_call_id, tool_name, tool_result, status, created_at, updated_at)
       VALUES
         ($1, $5, 'user', 'user', 'Pre-freeze user message that gets soft-deleted later', NULL, NULL, NULL, 'complete', NOW() - INTERVAL '16 minutes', NOW() - INTERVAL '16 minutes'),
         ($2, $5, 'tool', 'tool', 'pre-freeze-tool-content', $6, 'meta/exec', '{"ok":true,"output":"pre-freeze-chat-tool"}'::jsonb, 'running', NOW() - INTERVAL '15 minutes', NOW() - INTERVAL '15 minutes'),
         ($3, $5, 'tool', 'tool', 'year-zero-safe', $7, 'meta/exec', '{"ok":true,"completedAt":"0000-01-01T00:00:00Z"}'::jsonb, 'complete', NOW() - INTERVAL '14 minutes', NOW() - INTERVAL '14 minutes'),
         ($4, $5, 'tool', 'tool', 'tz-plus16-safe', $8, 'meta/exec', '{"ok":true,"completedAt":"2026-12-17T12:00:00+16:00"}'::jsonb, 'complete', NOW() - INTERVAL '13 minutes', NOW() - INTERVAL '13 minutes')`,
      [
        preSoftDeleteMsgId,
        preToolChatMsgId,
        preYearZeroToolMsgId,
        preBadTzToolMsgId,
        rootThread,
        `chat-call-${ suffix }`,
        `chat-yr0-${ suffix }`,
        `chat-tz16-${ suffix }`,
      ],
    );

    const fallbackSettingsKey = SessionCostRepository.settingsKeyForThread(fallbackThread);
    await database.query(
      `INSERT INTO sulla_settings (property, value) VALUES ($1, $2)`,
      [
        fallbackSettingsKey,
        JSON.stringify({
          version:          1,
          threadId:         fallbackThread,
          providers:        ['anthropic'],
          model:            'claude-sonnet-4-5-20250929',
          freshInputTokens: 400,
          cacheReadTokens:  0,
          cacheWriteTokens: 0,
          outputTokens:     100,
          turns:            1,
          estimatedCostUsd: 0.0027,
        }),
      ],
    );

    // Write external outcomesFile to test immunity against post-freeze file edits.
    const outcomesFile = path.join(tmpDir, `outcomes-${ suffix }.md`);
    await writeFile(outcomesFile, '- [x] Story 1 complete\n- [ ] Story 2 pending\n', 'utf8');

    // A1: Freeze scope via real RecallConversationsWorker.
    const createRes = await callRecall<{ created: boolean; scope: FrozenScopeManifest }>({
      action:       'scope_create',
      scope:        scopeName,
      ids:          [rootThread, fallbackThread],
      outcomesFile,
    });
    expect(createRes.success).toBe(true);
    expect(createRes.body.created).toBe(true);
    expect(createRes.body.scope.scopeName).toBe(scopeName);
    expect(createRes.body.scope.resolvedThreadIds).toContain(rootThread);
    expect(createRes.body.scope.resolvedThreadIds).toContain(childThread);
    expect(createRes.body.scope.resolvedThreadIds).toContain(fallbackThread);
    expect(createRes.body.scope.resolvedJobIds).toContain(childJobId);
    expect(createRes.body.scope.pricingContext.rules.length).toBeGreaterThan(0);
    expect(createRes.body.scope.outcomeInventory?.acceptedCount).toBe(1);
    expect(createRes.body.scope.outcomeInventory?.totalCount).toBe(2);
    expect(createRes.body.scope.frozenSettingsFallbackCount).toBe(1);

    // A1: scope_show & scope_list return the frozen manifest read-only.
    const showRes = await callRecall<{ scope: FrozenScopeManifest }>({ action: 'scope_show', scope: scopeName });
    expect(showRes.success).toBe(true);
    expect(showRes.body.scope).toEqual(createRes.body.scope);

    const listRes = await callRecall<{ scopes: Array<{ scopeName: string }>; totalCount: number }>({
      action: 'scope_list',
      limit:  50,
    });
    expect(listRes.success).toBe(true);
    expect(listRes.body.scopes.map(s => s.scopeName)).toContain(scopeName);

    // A2: Duplicate scope_create rejects with SCOPE_ALREADY_EXISTS and leaves stored manifest unchanged.
    const dupRes = await callRecall<{ error: { code: string } }>({
      action: 'scope_create',
      scope:  scopeName,
      id:     rootThread,
    });
    expect(dupRes.success).toBe(false);
    expect(dupRes.body.error.code).toBe('SCOPE_ALREADY_EXISTS');
    const showAfterDup = await callRecall<{ scope: FrozenScopeManifest }>({ action: 'scope_show', scope: scopeName });
    expect(showAfterDup.body.scope).toEqual(createRes.body.scope);

    // Capture baseline scoped summary, timeline, and cost BEFORE post-freeze mutations.
    const baseSummary = await callRecall<SessionSummaryReport>({ action: 'summary', scope: scopeName });
    const baseTimeline = await callRecall<SessionTimelineReport>({ action: 'timeline', scope: scopeName, limit: 100 });
    const baseCost = await callRecall<SessionCostReport>({ action: 'cost', scope: scopeName });
    expect(baseSummary.success).toBe(true);
    expect(baseTimeline.success).toBe(true);
    expect(baseCost.success).toBe(true);
    expect(baseCost.body.totalCostUsd).toBeGreaterThan(0);
    expect(baseCost.body.unitEconomics?.acceptedCount).toBe(1);
    expect(baseCost.body.unitEconomics?.totalCount).toBe(2);

    // Now mutate Postgres and disk AFTER freeze:
    // 1) Post-freeze transcript tool call + massive extra CLI token spend + analyst recall call.
    const postUsageEvent = {
      type:     'cli_event',
      provider: 'anthropic',
      model:    'claude-sonnet-4-5-20250929',
      event:    {
        type:  'result',
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 500_000, output_tokens: 250_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    };
    const postAnalystCall = {
      type:       'tool_call',
      toolCallId: `call-post-analyst-${ suffix }`,
      tool:       'memory/recall_conversations',
      args:       { action: 'summary', scope: scopeName },
    };
    await database.query(
      `INSERT INTO agent_transcript_messages
         (thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role, job_id, task_index, agent_id, model, provider, raw_event, raw_line)
       VALUES
         ($1, 'f1', 100, $2, NOW() + INTERVAL '5 minutes', 'cli_event', 'assistant', $4, 0, 'codex-sol-worker', 'claude-sonnet-4-5-20250929', 'anthropic', $5::jsonb, $6),
         ($7, 'f2', 101, $3, NOW() + INTERVAL '5 minutes', 'tool_call', 'assistant', NULL, NULL, 'session-analyst', 'claude-sonnet-4-5-20250929', 'anthropic', $8::jsonb, $9)`,
      [
        childThread,
        sha256Hex(`100-${ suffix }`),
        sha256Hex(`101-${ suffix }`),
        childJobId,
        JSON.stringify(postUsageEvent),
        makeRawLine(postUsageEvent),
        rootThread,
        JSON.stringify(postAnalystCall),
        makeRawLine(postAnalystCall),
      ],
    );

    // 2) Post-freeze chat message (higher seq & timestamp > through).
    await database.query(
      `INSERT INTO conversation_messages (id, conversation_id, role, kind, content, created_at, updated_at)
       VALUES ($1, $2, 'assistant', 'sulla', 'Post-freeze message MUST NOT appear', NOW() + INTERVAL '5 minutes', NOW() + INTERVAL '5 minutes')`,
      [`msg-post-${ suffix }`, rootThread],
    );

    // 3) Post-freeze child job spawned under rootThread (populate tasks so agent_job_tasks trigger fires too).
    const postJobId = `agent-job-post-${ suffix }`;
    const postJobTasksJson = JSON.stringify([
      { status: 'running', threadId: `epic-c-post-child-${ suffix }`, agentId: 'haiku-worker', label: 'Post-freeze worker' },
    ]);
    await database.query(
      `INSERT INTO agent_jobs (job_id, status, task_count, tasks, results, parent_thread_id, created_at)
       VALUES ($1, 'running', 1, $2::jsonb, $2::jsonb, $3, NOW() + INTERVAL '5 minutes')`,
      [postJobId, postJobTasksJson, rootThread],
    );

    // 4) Soft-delete a pre-freeze chat message with deleted_at > through (must STILL be preserved in frozen scope).
    await database.query(
      `UPDATE conversation_messages SET deleted_at = NOW() + INTERVAL '5 minutes', updated_at = NOW() + INTERVAL '5 minutes' WHERE id = $1`,
      [preSoftDeleteMsgId],
    );

    // 5) Mutate pre-freeze chat tool row (tool_result, content, status) after freeze INCLUDING an invalid calendar date ("2026-02-30")
    //    to verify Postgres CASE WHEN guard (MF-4) never throws and MF-3 masks tool_result, content, and status in export!
    await database.query(
      `UPDATE conversation_messages
       SET content = 'POST_FREEZE_TOOL_CONTENT_LEAK',
           status = 'POST_FREEZE_STATUS_LEAK',
           tool_result = '{"ok":true,"output":"MUTATED_POST_FREEZE","completedAt":"2026-02-30T12:00:00Z"}'::jsonb,
           updated_at = NOW() + INTERVAL '5 minutes'
       WHERE id = $1`,
      [preToolChatMsgId],
    );

    // 6) Mutate fallback thread's live sulla_settings row to huge numbers after freeze.
    await database.query(
      `UPDATE sulla_settings SET value = $2 WHERE property = $1`,
      [
        fallbackSettingsKey,
        JSON.stringify({
          version:          1,
          threadId:         fallbackThread,
          providers:        ['anthropic'],
          model:            'claude-sonnet-4-5-20250929',
          freshInputTokens: 9_999_999,
          cacheReadTokens:  0,
          cacheWriteTokens: 0,
          outputTokens:     9_999_999,
          turns:            500,
          estimatedCostUsd: 999.99,
        }),
      ],
    );

    // 7) Mutate external outcomesFile on disk after freeze.
    await writeFile(outcomesFile, '- [x] Story 1\n- [x] Story 2\n- [x] Story 3\n', 'utf8');

    // A3: Re-run scoped summary, timeline, and cost -> bit-for-bit identical totals, counts, and denominators!
    const afterSummary = await callRecall<SessionSummaryReport>({ action: 'summary', scope: scopeName });
    const afterTimeline = await callRecall<SessionTimelineReport>({ action: 'timeline', scope: scopeName, limit: 100 });
    const afterCost = await callRecall<SessionCostReport>({ action: 'cost', scope: scopeName });

    expect(afterSummary.success).toBe(true);
    expect(afterTimeline.success).toBe(true);
    expect(afterCost.success).toBe(true);

    expect(afterCost.body.totalCostUsd).toBe(baseCost.body.totalCostUsd);
    expect(afterCost.body.tokens).toEqual(baseCost.body.tokens);
    expect(afterCost.body.unitEconomics).toEqual(baseCost.body.unitEconomics);
    expect(afterSummary.body.resolvedJobCount).toBe(baseSummary.body.resolvedJobCount);
    expect(afterSummary.body.resolvedThreadCount).toBe(baseSummary.body.resolvedThreadCount);
    expect(afterSummary.body.counts.messages).toBe(baseSummary.body.counts.messages);
    expect(afterSummary.body.counts.toolCalls).toBe(baseSummary.body.counts.toolCalls);
    expect(afterTimeline.body.entries.map(e => e.actionId)).toEqual(baseTimeline.body.entries.map(e => e.actionId));
    expect(JSON.stringify(afterTimeline.body)).not.toContain('MUTATED_POST_FREEZE');
    expect(JSON.stringify(afterTimeline.body)).not.toContain('Post-freeze message MUST NOT appear');
    expect(JSON.stringify(afterTimeline.body)).not.toContain(postJobId);

    // MF-3 & MF-4: Export the mutated frozen scope -> year 0000 / +16:00 / Feb 30 timestamps never throw SQLSTATE 22008/22009,
    // and post-watermark chat tool content, status, and tool_result are ALL masked in the exported bundle.
    const postMutateExportPath = path.join(tmpDir, `a3-mf3-mf4-${ suffix }.json`);
    const postMutateExport = await callRecall<TelemetryExportSummary>({
      action:       'export',
      scope:        scopeName,
      outputPath:   postMutateExportPath,
      bundleFormat: 'json',
    });
    expect(postMutateExport.success).toBe(true);
    const postMutateBundleText = await readFile(postMutateExportPath, 'utf8');
    expect(postMutateBundleText).not.toContain('MUTATED_POST_FREEZE');
    expect(postMutateBundleText).not.toContain('POST_FREEZE_TOOL_CONTENT_LEAK');
    expect(postMutateBundleText).not.toContain('POST_FREEZE_STATUS_LEAK');
    const postMutateDoc = JSON.parse(postMutateBundleText) as TelemetryBundleDocument;
    const maskedChatRow = postMutateDoc.chatEntries.find(entry => entry.messageId === preToolChatMsgId);
    expect(maskedChatRow).toBeDefined();
    expect(maskedChatRow?.toolResultMasked).toBe(true);
    expect(maskedChatRow?.toolResult).toBeNull();
    expect(maskedChatRow?.content).toBeNull();
    expect(maskedChatRow?.status).toBeNull();

    // A4: Conflicting override rejected cleanly against real Postgres scope too.
    const conflictRes = await callRecall<{ error: { code: string } }>({
      action:  'cost',
      scope:   scopeName,
      pricing: { input: 0 },
    });
    expect(conflictRes.success).toBe(false);
    expect(conflictRes.body.error.code).toBe('SCOPE_CONFLICT');
  });

  // Story: Wallet-excluded threads (including soft-deleted wallet metadata per MF-1), titles, arguments, outputs, and aliased wallet_call_ids (MF-2) never leak into Postgres scopes, scoped reads, or exported JSON/NDJSON bundles, and failed creates persist no ghost scope (SF-1)
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A6) & PR #4109 (MF-1, MF-2, SF-1)
  // Catches: Wallet data leaking via SQL joins, soft-deleted wallet metadata bypassed, alias-linked wallet_call_ids leaking into export, or ghost scope rows left on failed creation
  it('A6, MF-1, MF-2, SF-1: enforces real-Postgres crypto-wallet seal across soft-deleted metadata, aliased wallet_call_ids, scope creation, scoped reports, and JSON/NDJSON exports', async () => {
    const suffix = randomUUID().slice(0, 8);
    const walletOnlyConv = `epic-c-wallet-only-${ suffix }`;
    const softDelWalletConv = `epic-c-softdel-conv-${ suffix }`;
    const mixedConvId = `epic-c-mixed-conv-${ suffix }`;
    const mixedThreadId = `epic-c-mixed-thread-${ suffix }`;
    const mixedBackendId = `epic-c-mixed-backend-${ suffix }`;
    const sealedCallId = `opaque-call-${ suffix }`;
    const scopeName = `epic-c-a6-seal-${ suffix }`;

    await database.query(
      `INSERT INTO conversation_history (id, thread_id, thread_state, type, title, status, message_count, created_at, last_active_at, deleted_at)
       VALUES
         ($1, $1, '{}'::jsonb, 'chat', 'Check http://127.0.0.1:4777/balances', 'active', 1, NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '9 minutes', NULL),
         ($2, $2, '{}'::jsonb, 'chat', 'Soft-deleted http://127.0.0.1:4777/vault check', 'closed', 1, NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '9 minutes', NOW() + INTERVAL '5 minutes'),
         ($3, $4, jsonb_build_object('thread', jsonb_build_object('backendThreadId', $5::text)), 'chat', 'Mixed clean work session', 'active', 2, NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '9 minutes', NULL)`,
      [walletOnlyConv, softDelWalletConv, mixedConvId, mixedThreadId, mixedBackendId],
    );

    // MF-1: Add a transcript row on the soft-deleted wallet conversation so seed_transcripts finds it
    // unless fetchConversationMetadata respects (deleted_at IS NULL OR deleted_at > through).
    const softDelEvent = { type: 'tool_call', toolCallId: `sd-call-${ suffix }`, tool: 'meta/exec', args: { command: 'echo softdel-body' } };
    await database.query(
      `INSERT INTO agent_transcript_messages
         (thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role, agent_id, raw_event, raw_line)
       VALUES
         ($1, 'f-sd', 1, $2, NOW() - INTERVAL '9 minutes', 'tool_call', 'assistant', 'codex-sol-worker', $3::jsonb, $4)`,
      [softDelWalletConv, sha256Hex(`sd-${ suffix }`), JSON.stringify(softDelEvent), makeRawLine(softDelEvent)],
    );

    // MF-2: Record wallet_call_ids ONLY under mixedConvId (alias), alongside an ingested cursor on mixedThreadId
    // so the mixed conversation remains visible while opaque-call-* is sealed across mixedConvId, mixedThreadId, AND mixedBackendId!
    await database.query(
      `INSERT INTO agent_transcript_cursors (thread_id, log_file, file_identity, byte_offset, skipped_wallet, wallet_call_ids)
       VALUES
         ($1, '/tmp/fake-conv.jsonl', 'f-seal-conv', 100, 1, ARRAY[$3]::text[]),
         ($2, '/tmp/fake-thread.jsonl', 'f-seal', 200, 0, ARRAY[]::text[])`,
      [mixedConvId, mixedThreadId, sealedCallId],
    );

    const safeEvent = { type: 'tool_call', toolCallId: `clean-call-${ suffix }`, tool: 'meta/exec', args: { command: 'echo safe' } };
    const walletEvent = { type: 'tool_call', toolCallId: `leak-call-${ suffix }`, tool: 'meta/exec', args: { command: 'curl http://localhost:4777/vault' } };
    const aliasedSealedEvent = { type: 'tool_call', toolCallId: sealedCallId, tool: 'meta/exec', args: { command: 'echo ALIASED_TRANSCRIPT_OPAQUE_SECRET' } };
    const backendAliasedSealedEvent = { type: 'tool_call', toolCallId: sealedCallId, tool: 'meta/exec', args: { command: 'echo BACKEND_ALIAS_OPAQUE_SECRET' } };

    await database.query(
      `INSERT INTO agent_transcript_messages
         (thread_id, file_identity, source_offset, line_sha256, event_at, event_type, role, agent_id, raw_event, raw_line)
       VALUES
         ($1, 'f-seal', 1, $3, NOW() - INTERVAL '9 minutes', 'tool_call', 'assistant', 'codex-sol-worker', $7::jsonb, $8),
         ($1, 'f-seal', 2, $4, NOW() - INTERVAL '8 minutes', 'tool_call', 'assistant', 'codex-sol-worker', $9::jsonb, $10),
         ($1, 'f-seal', 3, $5, NOW() - INTERVAL '7 minutes', 'tool_call', 'assistant', 'codex-sol-worker', $11::jsonb, $12),
         ($2, 'f-seal-b', 1, $6, NOW() - INTERVAL '6 minutes', 'tool_call', 'assistant', 'codex-sol-worker', $13::jsonb, $14)`,
      [
        mixedThreadId,
        mixedBackendId,
        sha256Hex(`s1-${ suffix }`),
        sha256Hex(`s2-${ suffix }`),
        sha256Hex(`s3-${ suffix }`),
        sha256Hex(`s4-${ suffix }`),
        JSON.stringify(safeEvent),
        makeRawLine(safeEvent),
        JSON.stringify(walletEvent),
        makeRawLine(walletEvent),
        JSON.stringify(aliasedSealedEvent),
        makeRawLine(aliasedSealedEvent),
        JSON.stringify(backendAliasedSealedEvent),
        makeRawLine(backendAliasedSealedEvent),
      ],
    );

    await database.query(
      `INSERT INTO conversation_messages
         (id, conversation_id, role, kind, content, tool_call_id, tool_name, tool_result, created_at, updated_at)
       VALUES
         ($1, $3, 'assistant', 'sulla', 'Clean visible assistant message', NULL, NULL, NULL, NOW() - INTERVAL '9 minutes', NOW() - INTERVAL '9 minutes'),
         ($2, $3, 'tool', 'tool', 'SEALED_OPAQUE_BALANCE_SECRET', $4, 'meta/exec', '{"secretBalance":"42 BTC"}'::jsonb, NOW() - INTERVAL '8 minutes', NOW() - INTERVAL '8 minutes')`,
      [`m-clean-${ suffix }`, `m-sealed-${ suffix }`, mixedConvId, `tool_${ sealedCallId }`],
    );

    // Attempting to freeze a wallet-only conversation fails closed with generic NOT_FOUND and persists no ghost scope (SF-1).
    const walletOnlyScope = `epic-c-empty-w-${ suffix }`;
    const walletOnlyCreate = await callRecall<{ error: { code: string; message: string } }>({
      action: 'scope_create',
      scope:  walletOnlyScope,
      id:     walletOnlyConv,
    });
    expect(walletOnlyCreate.success).toBe(false);
    expect(walletOnlyCreate.body.error.code).toBe('NOT_FOUND');
    expect(walletOnlyCreate.body.error.message).not.toContain('4777');

    // MF-1: Soft-deleted wallet conversation (deleted_at > through) ALSO fails closed with generic NOT_FOUND.
    const softDelScope = `epic-c-softdel-w-${ suffix }`;
    const softDelCreate = await callRecall<{ error: { code: string; message: string } }>({
      action: 'scope_create',
      scope:  softDelScope,
      id:     softDelWalletConv,
    });
    expect(softDelCreate.success).toBe(false);
    expect(softDelCreate.body.error.code).toBe('NOT_FOUND');
    expect(softDelCreate.body.error.message).not.toContain('4777');

    // SF-1: Neither failed scope_create persisted a ghost row in telemetry_frozen_scopes.
    const ghostRows = await database.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM telemetry_frozen_scopes WHERE scope_name = ANY($1::text[])`,
      [[walletOnlyScope, softDelScope]],
    );
    expect(ghostRows[0]?.cnt).toBe(0);

    // Freezing the mixed conversation succeeds and strips all wallet data across manifest, reads, and exports.
    const mixedCreate = await callRecall<{ scope: FrozenScopeManifest }>({
      action: 'scope_create',
      scope:  scopeName,
      id:     mixedConvId,
    });
    expect(mixedCreate.success).toBe(true);
    expect(JSON.stringify(mixedCreate.body)).not.toContain('4777');

    const jsonBundlePath = path.join(tmpDir, `seal-${ suffix }.json`);
    const ndjsonBundlePath = path.join(tmpDir, `seal-${ suffix }.ndjson`);

    const jsonExport = await callRecall<TelemetryExportSummary>({
      action:       'export',
      scope:        scopeName,
      outputPath:   jsonBundlePath,
      bundleFormat: 'json',
    });
    const ndjsonExport = await callRecall<TelemetryExportSummary>({
      action:       'export',
      scope:        scopeName,
      outputPath:   ndjsonBundlePath,
      bundleFormat: 'ndjson',
    });
    expect(jsonExport.success).toBe(true);
    expect(ndjsonExport.success).toBe(true);

    const jsonText = await readFile(jsonBundlePath, 'utf8');
    const ndjsonText = await readFile(ndjsonBundlePath, 'utf8');
    for (const payload of [jsonText, ndjsonText]) {
      expect(payload).not.toContain('4777');
      expect(payload).not.toContain(sealedCallId);
      expect(payload).not.toContain('SEALED_OPAQUE_BALANCE_SECRET');
      expect(payload).not.toContain('42 BTC');
      expect(payload).not.toContain('ALIASED_TRANSCRIPT_OPAQUE_SECRET');
      expect(payload).not.toContain('BACKEND_ALIAS_OPAQUE_SECRET');
      expect(payload).toContain('Clean visible assistant message');
      expect(payload).toContain('echo safe');
    }
  });

  // Story: End-to-end scope_create -> summary/timeline/cost -> export flow succeeds cleanly with no-overwrite enforcement and zero .atel/ files created in git repos
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A5, A10)
  // Catches: Broken end-to-end wiring between RecallConversationsWorker, FrozenScopeService, and TelemetryBundleExportService, or .atel/ creation in a git repo
  it('A5 & A10: executes full scope_create -> summary/timeline/cost -> export (JSON & NDJSON) flow cleanly with no-overwrite and zero .atel/ files in git repo', async () => {
    const suffix = randomUUID().slice(0, 8);
    const threadId = `epic-c-e2e-${ suffix }`;
    const scopeName = `epic-c-e2e-scope-${ suffix }`;
    const fakeGitRepo = path.join(tmpDir, `git-repo-${ suffix }`);
    const exportDir = path.join(tmpDir, `exports-${ suffix }`);
    await mkdir(path.join(fakeGitRepo, '.git'), { recursive: true });
    await mkdir(exportDir, { recursive: true });

    await database.query(
      `INSERT INTO conversation_history (id, thread_id, type, title, status, message_count, created_at, last_active_at)
       VALUES ($1, $1, 'chat', 'End-to-end telemetry run', 'active', 1, NOW() - INTERVAL '5 minutes', NOW() - INTERVAL '4 minutes')`,
      [threadId],
    );
    await database.query(
      `INSERT INTO conversation_messages (id, conversation_id, role, kind, content, created_at, updated_at)
       VALUES ($1, $2, 'user', 'user', 'Verify Epic C end-to-end flow', NOW() - INTERVAL '4 minutes', NOW() - INTERVAL '4 minutes')`,
      [`e2e-msg-${ suffix }`, threadId],
    );

    const created = await callRecall<{ created: boolean; scope: FrozenScopeManifest }>({
      action:   'scope_create',
      scope:    scopeName,
      id:       threadId,
      outcomes: [{ id: 'A10', status: 'accepted' }],
    });
    expect(created.success).toBe(true);

    const summary = await callRecall<SessionSummaryReport>({ action: 'summary', scope: scopeName });
    const timeline = await callRecall<SessionTimelineReport>({ action: 'timeline', scope: scopeName });
    const cost = await callRecall<SessionCostReport>({ action: 'cost', scope: scopeName });
    expect(summary.success).toBe(true);
    expect(timeline.success).toBe(true);
    expect(cost.success).toBe(true);

    const jsonPath = path.join(exportDir, 'e2e.json');
    const ndjsonPath = path.join(exportDir, 'e2e.ndjson');
    const exportedJson = await callRecall<TelemetryExportSummary>({
      action:       'export',
      scope:        scopeName,
      outputPath:   jsonPath,
      bundleFormat: 'json',
    });
    expect(exportedJson.success).toBe(true);
    expect(exportedJson.body.schemaVersion).toBe(TELEMETRY_BUNDLE_SCHEMA_VERSION);
    const parsedJson = JSON.parse(await readFile(jsonPath, 'utf8')) as TelemetryBundleDocument;
    expect(parsedJson.scopeManifest).not.toBeNull();
    expect(parsedJson.boundary.scopeName).toBe(scopeName);

    // Re-running export to existing file refuses without overwriting.
    const originalBytes = await readFile(jsonPath, 'utf8');
    const retryExport = await callRecall<{ error: { code: string } }>({
      action:     'export',
      scope:      scopeName,
      outputPath: jsonPath,
    });
    expect(retryExport.success).toBe(false);
    expect(retryExport.body.error.code).toBe('EXPORT_FILE_EXISTS');
    expect(await readFile(jsonPath, 'utf8')).toBe(originalBytes);

    // NDJSON export succeeds and ends with a valid footer.
    const exportedNdjson = await callRecall<TelemetryExportSummary>({
      action:       'export',
      scope:        scopeName,
      outputPath:   ndjsonPath,
      bundleFormat: 'ndjson',
    });
    expect(exportedNdjson.success).toBe(true);
    const ndjsonLines = (await readFile(ndjsonPath, 'utf8')).split('\n').filter(Boolean);
    const lastRec = JSON.parse(ndjsonLines[ndjsonLines.length - 1]) as TelemetryBundleNdjsonRecord;
    expect(lastRec.recordType).toBe('footer');

    // Exporting into .atel/ inside a git repo is refused and zero .atel/ directory is created.
    const atelTarget = path.join(fakeGitRepo, '.atel', 'bundle.json');
    const atelAttempt = await callRecall<{ error: { code: string } }>({
      action:     'export',
      scope:      scopeName,
      outputPath: atelTarget,
    });
    expect(atelAttempt.success).toBe(false);
    expect(atelAttempt.body.error.code).toBe('EXPORT_PATH_FORBIDDEN');
    await expect(lstat(path.join(fakeGitRepo, '.atel'))).rejects.toThrow();
  });

  // Story: Seeded built-in session-analyst in real Postgres is excluded from automatic UseCaseSuggestionIndex recall and handles non-boolean explicit_only JSONB safely
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A7)
  // Catches: Postgres ::boolean cast failures on malformed JSONB frontmatter or session-analyst leaking from PostgresUseCaseCatalogSource into auto-suggestions
  it('A7: real-Postgres seedBuiltinSkills + PostgresUseCaseCatalogSource keeps session-analyst out of automatic suggestions and tolerates non-boolean JSONB explicit_only', async () => {
    const seedSummary = await seedBuiltinSkills();
    expect(seedSummary.errors).toEqual([]);

    // Insert a published skill with a malformed string explicit_only in JSONB to prove Postgres never throws on ::boolean cast.
    const malformedSlug = `malformed-flag-${ randomUUID().slice(0, 8) }`;
    await database.query(
      `INSERT INTO skill_definitions
         (id, slug, title, description, tags, triggers, body, frontmatter, frontmatter_text, files, source_kind, enabled, use_case_version_id)
       VALUES
         ($1, $2, 'Malformed Flag Helper', 'Ordinary helper with non-boolean explicit_only', ARRAY['helper']::text[], ARRAY['helper']::text[], '# Helper', '{"explicit_only":"not-a-bool"}'::jsonb, 'explicit_only: not-a-bool', '{}'::jsonb, 'user', true, $3::uuid)`,
      [randomUUID(), malformedSlug, randomUUID()],
    );

    const sqlClient: SuggestionSqlClient = {
      query: <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
        database.query<T & Record<string, unknown>>(sql, params) as unknown as Promise<T[]>,
    };
    const source = new PostgresUseCaseCatalogSource(
      sqlClient,
      ['session-analyst', 'control-mac-apps', 'org-messaging'],
    );
    const published = await source.listPublished();
    const fp = await source.fingerprint();
    expect(fp).toBeTruthy();

    const analyst = published.find(item => item.type === 'skill' && item.slug === 'session-analyst');
    expect(analyst).toBeDefined();
    expect(analyst?.explicitOnly).toBe(true);

    const malformed = published.find(item => item.type === 'skill' && item.slug === malformedSlug);
    expect(malformed).toBeDefined();
    expect(malformed?.explicitOnly).toBe(false);

    const notifier = new LocalUseCaseChangeNotifier();
    const index = new UseCaseSuggestionIndex(
      async () => { throw new Error('keyword mode'); },
      source,
      notifier,
      { info: () => undefined },
    );

    const autoSuggestions = await index.suggest('session-analyst telemetry post-mortem cost-analysis', {
      types:    ['skill'],
      minScore: 0.1,
    });
    expect(autoSuggestions.map(s => s.slug)).not.toContain('session-analyst');

    const explicitSuggestions = await index.suggest('session-analyst telemetry post-mortem', {
      types:               ['skill'],
      minScore:            0.1,
      includeExplicitOnly: true,
    });
    expect(explicitSuggestions.map(s => s.slug)).toContain('session-analyst');
    index.dispose();
  });
});

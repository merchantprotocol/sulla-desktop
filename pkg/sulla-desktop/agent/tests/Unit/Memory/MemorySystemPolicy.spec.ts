// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  recallV7SubjectMemory: vi.fn(),
  schedulerSubmit:       vi.fn(),
}));

vi.mock('../../../memory/V7SubjectMemory', () => ({
  recallV7SubjectMemory: mocks.recallV7SubjectMemory,
}));

vi.mock('../../../memory/V7MemoryAgents', () => ({
  v7MemoryScheduler: { submit: mocks.schedulerSubmit },
}));

vi.mock('../../../database/models/AgentDefinitionModel', () => ({
  AgentDefinitionModel: {
    findBySlug: vi.fn(async () => null),
  },
}));

vi.mock('../../../services/SubagentDirectory', () => ({
  buildSubagentDirectoryContext: vi.fn(async () => 'active-child-job-summary'),
}));

vi.mock('../../../services/UseCaseSuggestionQueryClient', () => ({
  IpcUseCaseSuggestionQuery: class {
    async query() { return []; }
  },
  UseCaseSuggestionQueryResolver: {
    resolve: () => ({ query: vi.fn(async () => []) }),
  },
}));

vi.mock('../../../services/SkillRecall', () => ({
  SkillRecallService: class {
    async buildContext() { return 'installed-skills-summary'; }
  },
}));

import {
  COMPACT_MEMORY_MAX_CHARS,
  COMPACT_MEMORY_MAX_LINES,
  DEFAULT_COMPACT_MEMORY_PATH,
  MEMORY_SYSTEM_COMPACT_PATH_SETTING,
  MEMORY_SYSTEM_MODE_SETTING,
  MEMORY_SYSTEM_SKIP_WORKERS_SETTING,
  MemorySystemPolicy,
} from '../../../memory/MemorySystemPolicy';
import { V7Dreamer } from '../../../memory/V7Dreamer';
import { runSubconsciousMiddleware, runV7MemoryWriter } from '../../../middleware/SubconsciousMiddleware';

function memoryPolicy(opts: {
  mode?:          unknown;
  skipWorkers?:   unknown;
  compactPath?:   unknown;
  files?:         Record<string, string>;
  embedderReady?: boolean;
}) {
  const files = new Map<string, string>(Object.entries(opts.files ?? {}));
  const settingsMap: Record<string, unknown> = {
    [MEMORY_SYSTEM_MODE_SETTING]:         opts.mode,
    [MEMORY_SYSTEM_SKIP_WORKERS_SETTING]: opts.skipWorkers,
    [MEMORY_SYSTEM_COMPACT_PATH_SETTING]: opts.compactPath,
  };
  const policy = new MemorySystemPolicy({
    settings:      { get: async (key, fallback) => (settingsMap[key] !== undefined ? settingsMap[key] : fallback) },
    resolveRoot:   () => '/mock-sulla-files',
    readFile:      (p) => (files.has(p) ? files.get(p)! : null),
    writeFile:     (p, content) => { files.set(p, content) },
    fileExists:    (p) => files.has(p),
    checkEmbedder: () => opts.embedderReady === true,
  });
  return { policy, files };
}

describe('MemorySystemPolicy unit behavior', () => {
  beforeEach(() => {
    mocks.recallV7SubjectMemory.mockReset();
    mocks.schedulerSubmit.mockReset();
  });

  it('normalizes invalid modes and rejects path traversal in compact memory path', () => {
    expect(MemorySystemPolicy.normalizeMode('files-only')).toBe('files-only');
    expect(MemorySystemPolicy.normalizeMode('compact-file')).toBe('compact-file');
    expect(MemorySystemPolicy.normalizeMode('v7-subject-memory')).toBe('v7-subject-memory');
    expect(MemorySystemPolicy.normalizeMode('bogus')).toBe('v7-subject-memory');
    expect(MemorySystemPolicy.normalizeMode(null)).toBe('v7-subject-memory');

    expect(MemorySystemPolicy.normalizeCompactPath('Memory/custom.md')).toBe('Memory/custom.md');
    expect(MemorySystemPolicy.normalizeCompactPath('../secrets.md')).toBe(DEFAULT_COMPACT_MEMORY_PATH);
    expect(MemorySystemPolicy.normalizeCompactPath('/etc/passwd')).toBe(DEFAULT_COMPACT_MEMORY_PATH);
    expect(MemorySystemPolicy.normalizeCompactPath('Memory/a\0b.md')).toBe(DEFAULT_COMPACT_MEMORY_PATH);
    expect(MemorySystemPolicy.normalizeCompactPath('')).toBe(DEFAULT_COMPACT_MEMORY_PATH);
  });

  it('files-only disables recall, v7 writer, and v7 dreamer across all threads', async () => {
    const { policy } = memoryPolicy({ mode: 'files-only' });
    expect(await policy.decideRecall({ threadId: 'thread_1' })).toEqual({ kind: 'none', reason: 'mode:files-only' });
    expect(await policy.decideRecall({ threadId: 'spawn-agent-builder-1' })).toEqual({ kind: 'none', reason: 'mode:files-only' });
    expect(await policy.shouldRunV7Writer({ threadId: 'thread_1' })).toBe(false);
    expect(await policy.shouldRunV7Dreamer()).toBe(false);
  });

  it('compact-file loads bounded markdown for top-level chats, skips delegated workers, and disables background v7 jobs', async () => {
    const longBody = Array.from({ length: COMPACT_MEMORY_MAX_LINES + 40 }, (_, i) => `Line ${ i + 1 }: ${ 'x'.repeat(25) }`).join('\n');
    const { policy } = memoryPolicy({
      mode:  'compact-file',
      files: { '/mock-sulla-files/Memory/MEMORY.md': longBody },
    });

    const topLevel = await policy.decideRecall({ threadId: 'thread_main' });
    expect(topLevel.kind).toBe('compact-file');
    expect(topLevel.truncated).toBe(true);
    expect(topLevel.text).toContain('# Compact Memory (Memory/MEMORY.md)');
    expect(topLevel.text).toContain('Truncated at');
    expect((topLevel.text || '').length).toBeLessThan(COMPACT_MEMORY_MAX_CHARS + 250);

    // Delegated workers stay clean regardless of spawn mechanism.
    expect(await policy.decideRecall({ threadId: 'spawn-agent-builder-1' })).toEqual({ kind: 'none', reason: 'worker-scoped' });
    expect(await policy.decideRecall({ threadId: 'thread_2', isSubAgent: true })).toEqual({ kind: 'none', reason: 'worker-scoped' });
    expect(await policy.decideRecall({ threadId: 'thread_3', parentJobId: 'job-1' })).toEqual({ kind: 'none', reason: 'worker-scoped' });

    expect(await policy.shouldRunV7Writer({ threadId: 'thread_main' })).toBe(false);
    expect(await policy.shouldRunV7Dreamer()).toBe(false);
  });

  it('v7-subject-memory honors skipWorkers toggle without disabling top-level chats or dreamer', async () => {
    const { policy } = memoryPolicy({ mode: 'v7-subject-memory', skipWorkers: true, embedderReady: false });

    expect(await policy.decideRecall({ threadId: 'thread_main' })).toEqual({ kind: 'v7-subject-memory' });
    expect(await policy.shouldRunV7Writer({ threadId: 'thread_main' })).toBe(true);
    expect(await policy.shouldRunV7Dreamer()).toBe(true);

    expect(await policy.decideRecall({ threadId: 'spawn-agent-quick-fixer-1' })).toEqual({ kind: 'none', reason: 'worker-skipped' });
    expect(await policy.shouldRunV7Writer({ threadId: 'spawn-agent-quick-fixer-1' })).toBe(false);

    const status = await policy.getStatus();
    expect(status.v7EmbedderAvailable).toBe(false);
    expect(status.compactFileExists).toBe(false);
  });

  it('ensureCompactFile creates a starter file once and never overwrites existing content', async () => {
    const { policy, files } = memoryPolicy({ mode: 'compact-file' });
    const first = await policy.ensureCompactFile();
    expect(first).toEqual({ created: true, resolvedPath: '/mock-sulla-files/Memory/MEMORY.md' });
    expect(files.get('/mock-sulla-files/Memory/MEMORY.md')).toContain('# Sulla Memory Index');

    files.set('/mock-sulla-files/Memory/MEMORY.md', 'Custom owner rules');
    const second = await policy.ensureCompactFile();
    expect(second).toEqual({ created: false, resolvedPath: '/mock-sulla-files/Memory/MEMORY.md' });
    expect(files.get('/mock-sulla-files/Memory/MEMORY.md')).toBe('Custom owner rules');
  });

  it('gates V7Dreamer before any Postgres read, duplicate sweep, or model call when v7 is not active', async () => {
    const { policy } = memoryPolicy({ mode: 'files-only' });
    const loadWindow = vi.fn();
    const sweep = vi.fn();
    const dream = vi.fn();
    const dreamer = new V7Dreamer({
      store:     { loadWindow, loadContext: vi.fn(), appendDream: vi.fn() },
      cursor:    { getLastWindowEnd: vi.fn(), setLastWindowEnd: vi.fn(), getIntervalMinutes: vi.fn() },
      model:     { dream },
      sweeper:   { sweep },
      isEnabled: () => policy.shouldRunV7Dreamer(),
      log:       () => {},
    });

    const result = await dreamer.run({ trigger: 'cron', force: true });
    expect(result.outcome).toBe('skipped_disabled');
    expect(loadWindow).not.toHaveBeenCalled();
    expect(sweep).not.toHaveBeenCalled();
    expect(dream).not.toHaveBeenCalled();
  });

  it('integrates all 3 modes cleanly through SubconsciousMiddleware pre-turn recall and post-turn writer', async () => {
    const makeState = (threadId: string) => ({
      messages: [{ role: 'user', content: 'Please review the staging deploy checklist.' }],
      metadata: { threadId, brainMemoryContext: 'stale-previous-value' },
    }) as any;

    // 1. files-only -> clears stale brainMemoryContext, 0 v7 calls, 0 writer submits, preserves subagent directory.
    const filesOnly = memoryPolicy({ mode: 'files-only' }).policy;
    const s1 = makeState('thread_files_only');
    await runSubconsciousMiddleware(s1, { includeObservations: true, memoryPolicy: filesOnly });
    expect(s1.metadata.brainMemoryContext).toBe('');
    expect(s1.metadata.subagentDirectoryContext).toBe('active-child-job-summary');
    expect(s1.metadata.skillRecallContext).toBe('installed-skills-summary');
    expect(mocks.recallV7SubjectMemory).not.toHaveBeenCalled();
    runV7MemoryWriter(s1, { includeObservations: true, memoryPolicy: filesOnly });
    await Promise.resolve();
    expect(mocks.schedulerSubmit).not.toHaveBeenCalled();

    // 2. compact-file -> injects compact Markdown on top-level chat, skips worker, 0 v7 calls, 0 writer submits.
    const compact = memoryPolicy({
      mode:  'compact-file',
      files: { '/mock-sulla-files/Memory/MEMORY.md': '- Always run architecture-guard before PRs.' },
    }).policy;
    const s2 = makeState('thread_compact');
    await runSubconsciousMiddleware(s2, { includeObservations: true, memoryPolicy: compact });
    expect(s2.metadata.brainMemoryContext).toContain('Always run architecture-guard before PRs.');
    expect(mocks.recallV7SubjectMemory).not.toHaveBeenCalled();
    const s2Worker = makeState('spawn-agent-builder-1');
    await runSubconsciousMiddleware(s2Worker, { includeObservations: true, memoryPolicy: compact });
    expect(s2Worker.metadata.brainMemoryContext).toBe('');
    runV7MemoryWriter(s2, { includeObservations: true, memoryPolicy: compact });
    await Promise.resolve();
    expect(mocks.schedulerSubmit).not.toHaveBeenCalled();

    // 3. v7-subject-memory -> calls recallV7SubjectMemory and submits post-turn writer.
    mocks.recallV7SubjectMemory.mockResolvedValue({ text: 'v7 recalled block', stats: { sections: {} } });
    const v7 = memoryPolicy({ mode: 'v7-subject-memory' }).policy;
    const s3 = makeState('thread_v7');
    await runSubconsciousMiddleware(s3, { includeObservations: true, memoryPolicy: v7 });
    expect(mocks.recallV7SubjectMemory).toHaveBeenCalledTimes(1);
    expect(s3.metadata.brainMemoryContext).toBe('v7 recalled block');
    runV7MemoryWriter(s3, { includeObservations: true, memoryPolicy: v7 });
    await vi.waitFor(() => expect(mocks.schedulerSubmit).toHaveBeenCalledTimes(1));
  });
});

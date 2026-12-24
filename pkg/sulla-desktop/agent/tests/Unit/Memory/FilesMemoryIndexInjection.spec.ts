// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';

import { tmpdir } from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({
  postgresClient: {
    query: async () => [],
    queryOne: async () => null,
    queryAll: async () => [],
    queryWithResult: async () => ({ rows: [], rowCount: 0 }),
    isConnected: () => true,
    onAvailable: () => () => undefined,
  },
}));

import { getBuiltinAgentSpecs, renderBuiltinAgent } from '../../../builtinAgents';
import { CodexService } from '../../../languagemodels/CodexService';
import { MEMORY_CHAR_BUDGET, measureInjectedMemoryBlocks } from '../../../memory/MemoryBudget';
import { FilesMemoryIndexService } from '../../../memory/FilesMemoryIndexService';
import * as subconscious from '../../../middleware/SubconsciousMiddleware';
import { BaseNode } from '../../../nodes/BaseNode';
import { SystemPromptBuilder, type PromptBuildContext } from '../../../prompts/SystemPromptBuilder';
import { SOUL_CONTENT } from '../../../prompts/sections/soul';
import { QuotaWaitParkingPolicy } from '../../../services/QuotaWaitParkingPolicy';
import { RecallDedupe } from '../../../utils/recallDedupe';

import type { BaseThreadState, NodeResult } from '../../../nodes/Graph';

class ContextProbeNode extends BaseNode {
  constructor() { super('files-memory-index-probe', 'Files memory index probe'); }
  async execute(state: BaseThreadState): Promise<NodeResult<BaseThreadState>> {
    return { state, decision: { type: 'end' } } as any;
  }
  inject(state: BaseThreadState): void {
    this.injectSubconsciousAssistantContext(state);
  }
  strip(state: BaseThreadState): void {
    this.stripInjectedContextBlocks(state);
  }
}

function makeChatState(overrides: Record<string, unknown> = {}): BaseThreadState {
  return {
    metadata: {
      threadId: 'thread-file-memory-index',
      turnId: 'turn-1',
      agentId: 'conversationalist',
      inputSource: 'voice',
      ...overrides,
    },
    messages: [
      { role: 'user', content: 'Check the latest deployment notes.' },
    ],
  } as unknown as BaseThreadState;
}

function makePromptBuildContext(): PromptBuildContext {
  const specs = getBuiltinAgentSpecs();
  const worker = specs.find(agent => agent.slug === 'quick-fixer')!;
  const content = renderBuiltinAgent(worker, '/tmp/file-memory-cache-test', { name: '', email: '' });
  const dbSections: NonNullable<PromptBuildContext['dbSections']> = new Map();
  dbSections.set('soul', {
    content: SOUL_CONTENT,
    priority: 20,
    cacheStability: 'stable',
    isGenerated: true,
  });
  return {
    mode: 'full',
    agentId: worker.slug,
    agentConfig: { name: content.name, prompt: content.prompt_content },
    provider: 'anthropic',
    chatMode: 'text',
    trustLevel: 'trusted',
    isSubAgent: true,
    isHeartbeat: false,
    wsChannel: 'sulla-desktop',
    agentAwareness: true,
    templateVars: {},
    agentSectionOverrides: new Map(),
    excludeSections: new Set(['observational_memory']),
    basePrompt: '',
    dbSections,
  };
}

describe('Files-backed Memory/MEMORY.md auto-injection, prompt-cache stability, and isolation', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Story: Normal chat turns auto-inject attribute-free <file_memory_index> alongside <brain_memory> with zero thinking-line spam
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC4)
  // Catches: missing <file_memory_index> sibling block, unwanted progress() chatter, or altering <brain_memory>
  it('injects <file_memory_index> alongside <brain_memory> without emitting progress() thinking lines for the index read', async () => {
    const state = makeChatState();
    const indexPayload = `${ FilesMemoryIndexService.SOURCE_HEADER }\n- [Memory/sulla/runbook.md](Memory/sulla/runbook.md) — Deploy runbook`;
    const rendered = '<memory domain="projects" id="syn-1"><statement>Use staged rollouts.</statement></memory>';
    const progressMessages: string[] = [];

    await subconscious.runSubconsciousMiddleware(state, {
      includeObservations: true,
      onProgress: (msg) => progressMessages.push(msg),
      multiDomainMemoryRecall: {
        retrieve: async (_query, renderedBudget) => ({
          status: 'ready',
          memoryEvidence: [{ domain: 'projects' }],
          conversationEvidence: [],
          rendered,
          renderedCharacters: rendered.length,
          renderedBudget,
          windowedDomains: [],
        }) as any,
      },
      filesMemoryIndex: { readIndex: async () => indexPayload },
    });

    new ContextProbeNode().inject(state);

    const synthetic = state.messages.filter((m: any) => m.metadata?.source === 'subconscious_context') as any[];
    expect(synthetic).toHaveLength(1);
    expect(synthetic[0].content).toContain(`<brain_memory>\n<multi_domain_memory>\n${ rendered }\n</multi_domain_memory>\n</brain_memory>`);
    expect(synthetic[0].content).toContain(`<file_memory_index>\n${ indexPayload }\n</file_memory_index>`);
    // Attribute-free opening tag only.
    expect(synthetic[0].content).not.toMatch(/<file_memory_index\s+/);
    // Index read must not emit progress() thinking-line spam.
    expect(progressMessages.some(msg => /memory\.md|file.?memory|index/i.test(msg))).toBe(false);
  });

  // Story: Auto-injecting or mutating Memory/MEMORY.md never alters static system prompt prefixes or CLI stableHash cache keys
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC4)
  // Catches: prompt cache busts when MEMORY.md is created or edited between turns
  it('keeps SystemPromptBuilder, __anthropicSystemBlocks, and Codex CLI stableHash byte-identical across absent, present, and mutated MEMORY.md', async () => {
    const promptBefore = await SystemPromptBuilder.build(makePromptBuildContext());
    const codex = new CodexService(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { logToolCall: async () => undefined, logToolResult: async () => undefined } as any,
    );

    const snapshots: Array<{ text: string; anthropicJson: string; stableHash: string }> = [];
    for (const indexContent of [
      null,
      `${ FilesMemoryIndexService.SOURCE_HEADER }\n- [Memory/sulla/a.md](Memory/sulla/a.md) — First`,
      `${ FilesMemoryIndexService.SOURCE_HEADER }\n- [Memory/sulla/b.md](Memory/sulla/b.md) — Mutated`,
    ]) {
      const state = makeChatState({ threadId: 'cache-thread' });
      await subconscious.runSubconsciousMiddleware(state, {
        includeObservations: true,
        multiDomainMemoryRecall: {
          retrieve: async (_q, renderedBudget) => ({
            status: 'ready', memoryEvidence: [], conversationEvidence: [],
            rendered: '', renderedCharacters: 0, renderedBudget, windowedDomains: [],
          }) as any,
        },
        filesMemoryIndex: { readIndex: async () => indexContent },
      });
      new ContextProbeNode().inject(state);

      const promptNow = await SystemPromptBuilder.build(makePromptBuildContext());
      const codexPrefix = await (codex as any).buildUserMessageContextPrefix(state, { convId: 'conv-cache', isNewSession: true });
      snapshots.push({
        text: promptNow.text,
        anthropicJson: JSON.stringify(promptNow.anthropicSystem),
        stableHash: codexPrefix.stableHash,
      });
    }

    expect(snapshots[0].text).toBe(promptBefore.text);
    expect(snapshots[1].text).toBe(snapshots[0].text);
    expect(snapshots[2].text).toBe(snapshots[0].text);
    expect(snapshots[1].anthropicJson).toBe(snapshots[0].anthropicJson);
    expect(snapshots[2].anthropicJson).toBe(snapshots[0].anthropicJson);
    expect(snapshots[0].stableHash).not.toBe('');
    expect(snapshots[1].stableHash).toBe(snapshots[0].stableHash);
    expect(snapshots[2].stableHash).toBe(snapshots[0].stableHash);
  });

  // Story: MemoryBudgetGuard never drops <brain_memory> near its 40,000-character limit just because <file_memory_index> is also present
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC5)
  // Catches: file_memory_index pushing brain memory over MEMORY_CHAR_BUDGET and wiping recalled domain memory
  it('never causes MemoryBudgetGuard to drop <brain_memory> when brain memory is right at the 40,000-char cap alongside an 8 KB index', () => {
    const brainWrapperChars = measureInjectedMemoryBlocks('x') - 1;
    const maxBrain = 'b'.repeat(MEMORY_CHAR_BUDGET - brainWrapperChars);
    const largeIndex = `${ FilesMemoryIndexService.SOURCE_HEADER }\n${ 'i'.repeat(8_000) }`;

    const state = makeChatState({
      brainMemoryContext: maxBrain,
      fileMemoryIndexContext: largeIndex,
    });

    new ContextProbeNode().inject(state);

    expect((state.metadata as any).brainMemoryContext).toBe(maxBrain);
    const synthetic = state.messages.find((m: any) => m.metadata?.source === 'subconscious_context') as any;
    expect(synthetic?.content).toContain(`<brain_memory>\n${ maxBrain }\n</brain_memory>`);
    expect(synthetic?.content).toContain(`<file_memory_index>\n${ largeIndex }\n</file_memory_index>`);
  });

  // Story: RecallDedupe treats file_memory_index as a whole-section content hash without splitting markdown links on ITEM_ID
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC4)
  // Catches: RecallDedupe line-splitting [Memory/sulla/foo.md] markdown links or losing unchanged/changed dedupe behavior
  it('dedupes <file_memory_index> by full section hash without splitting markdown [links]', () => {
    const dedupe = new RecallDedupe();
    const blockV1 = [
      '<file_memory_index>',
      FilesMemoryIndexService.SOURCE_HEADER,
      '- [Memory/sulla/alpha.md](Memory/sulla/alpha.md) — Alpha runbook',
      '- [Memory/sulla/beta.md](Memory/sulla/beta.md) — Beta runbook',
      '</file_memory_index>',
    ].join('\n');
    const blockV2 = [
      '<file_memory_index>',
      FilesMemoryIndexService.SOURCE_HEADER,
      '- [Memory/sulla/alpha.md](Memory/sulla/alpha.md) — Alpha runbook',
      '- [Memory/sulla/beta.md](Memory/sulla/beta.md) — Beta runbook (updated)',
      '</file_memory_index>',
    ].join('\n');

    // First turn sends full block.
    expect(dedupe.dedupe('conv-1', 'sess-1', blockV1)).toBe(blockV1);
    // Identical second turn in same session is fully suppressed.
    expect(dedupe.dedupe('conv-1', 'sess-1', blockV1)).toBe('');
    // Updating one line's description (same [link] token!) resends the ENTIRE section intact rather than dropping it as a seen ITEM_ID.
    expect(dedupe.dedupe('conv-1', 'sess-1', blockV2)).toBe(blockV2);

    // Neutralized embedded closing tags cannot break RecallDedupe's non-greedy section match.
    const neutralizedBody = [
      FilesMemoryIndexService.SOURCE_HEADER,
      '- note mentioning &lt;/file_memory_index> safely',
    ].join('\n');
    const blockWithNeutralizedTag = `<file_memory_index>\n${ neutralizedBody }\n</file_memory_index>`;
    expect(dedupe.dedupe('conv-2', 'sess-1', blockWithNeutralizedTag)).toBe(blockWithNeutralizedTag);
    expect(dedupe.dedupe('conv-2', 'sess-1', blockWithNeutralizedTag)).toBe('');
  });

  // Story: BaseNode.stripInjectedContextBlocks preserves <file_memory_index> mentioned in real assistant replies while removing synthetic context carriers
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC4)
  // Catches: regex-stripping a real assistant explanation that quotes <file_memory_index>...</file_memory_index>
  it('preserves <file_memory_index> discussed in real assistant prose while replacing only the synthetic subconscious_context carrier', () => {
    const realReply = 'Look inside <file_memory_index>your Memory/MEMORY.md pointers</file_memory_index> to see linked files.';
    const state = {
      metadata: {
        threadId: 'strip-thread',
        turnId: 'turn-2',
        fileMemoryIndexContext: `${ FilesMemoryIndexService.SOURCE_HEADER }\n- [Memory/sulla/note.md](Memory/sulla/note.md) — New note`,
      },
      messages: [
        {
          role: 'assistant',
          content: '<file_memory_index>\nOld synthetic carrier\n</file_memory_index>',
          metadata: { source: 'subconscious_context', _synthetic: true },
        },
        { role: 'user', content: 'Where does the memory index show up?' },
        { role: 'assistant', content: realReply },
        { role: 'user', content: 'Got it, next question.' },
      ],
    } as unknown as BaseThreadState;

    const probe = new ContextProbeNode();
    probe.strip(state);
    // Real assistant prose still contains its quoted <file_memory_index> block.
    expect((state.messages.find(m => m.role === 'assistant' && !(m as any).metadata?._synthetic) as any).content).toBe(realReply);

    probe.inject(state);
    const assistantMessages = state.messages.filter(m => m.role === 'assistant') as any[];
    expect(assistantMessages.find(m => !m.metadata?._synthetic)?.content).toBe(realReply);
    const synthetic = assistantMessages.filter(m => m.metadata?.source === 'subconscious_context');
    expect(synthetic).toHaveLength(1);
    expect(synthetic[0].content).toContain('New note');
    expect(synthetic[0].content).not.toContain('Old synthetic carrier');
  });

  // Story: Workflow turns and quota-wait early returns never inject <file_memory_index> and always clear stale fileMemoryIndexContext
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC6)
  // Catches: stale Memory/MEMORY.md leaking into workflow runs or quota-parked turns
  it('clears stale fileMemoryIndexContext and skips index reads on workflow turns and quota-wait early returns', async () => {
    const workflowFlags = [
      { workflowNodeId: 'node-1' },
      { activeWorkflow: { id: 'wf-1' } },
      { scopedWorkflowId: 'wf-scoped-1' },
    ];

    for (const flag of workflowFlags) {
      const readIndex = vi.fn(async () => 'SHOULD_NOT_BE_READ');
      const state = makeChatState({
        fileMemoryIndexContext: 'STALE_INDEX_FROM_PRIOR_TURN',
        ...flag,
      });

      await subconscious.runSubconsciousMiddleware(state, {
        includeObservations: true,
        filesMemoryIndex: { readIndex },
      });

      expect(readIndex).not.toHaveBeenCalled();
      expect((state.metadata as any).fileMemoryIndexContext).toBe('');

      // Even if a caller populates stale metadata right before BaseNode injection, workflow guard clears it too.
      (state.metadata as any).fileMemoryIndexContext = 'STALE_BEFORE_INJECT';
      new ContextProbeNode().inject(state);
      expect((state.metadata as any).fileMemoryIndexContext).toBe('');
      expect(state.messages.some((m: any) => String(m.content).includes('file_memory_index'))).toBe(false);
    }

    // Quota-wait early return clears stale fileMemoryIndexContext and does not read index.
    vi.spyOn(QuotaWaitParkingPolicy.prototype, 'hasProviderStateForRoute').mockReturnValue(true);
    vi.spyOn(QuotaWaitParkingPolicy.prototype, 'check').mockResolvedValue({
      providerId: 'anthropic',
      decision: { blocked: true, kind: 'quota', untilMs: Date.now() + 60_000, reason: 'synthetic quota' },
      statusText: 'Waiting on quota',
    } as any);

    const readIndexQuota = vi.fn(async () => 'SHOULD_NOT_BE_READ');
    const quotaState = makeChatState({ fileMemoryIndexContext: 'STALE_BEFORE_QUOTA' });

    await subconscious.runSubconsciousMiddleware(quotaState, {
      includeObservations: true,
      filesMemoryIndex: { readIndex: readIndexQuota },
    });

    expect(readIndexQuota).not.toHaveBeenCalled();
    expect((quotaState.metadata as any).fileMemoryIndexContext).toBe('');
  });

  // Story: Remote support sessions never receive private <file_memory_index> content
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC6)
  // Catches: leaking personal/operator Memory/MEMORY.md pointers into external support sessions
  it('excludes <file_memory_index> during remote support sessions while keeping <support_context>', () => {
    const state = makeChatState({
      supportSessionId: 'support-session-123',
      supportContext: 'Only use approved support tools.',
      fileMemoryIndexContext: `${ FilesMemoryIndexService.SOURCE_HEADER }\n- [Memory/sulla/private.md](Memory/sulla/private.md) — Private note`,
      brainMemoryContext: '<multi_domain_memory>private recall</multi_domain_memory>',
    });

    new ContextProbeNode().inject(state);

    const synthetic = state.messages.filter((m: any) => m.metadata?.source === 'subconscious_context') as any[];
    expect(synthetic).toHaveLength(1);
    expect(synthetic[0].content).toContain('<support_context>');
    expect(synthetic[0].content).not.toContain('file_memory_index');
    expect(synthetic[0].content).not.toContain('Private note');
  });

  // Story: SubconsciousMiddleware forwards trimmed FilesCallerContext (with conversationId/resolveAgentIdentity fallbacks) and meta.options.abort as signal
  // Asked: 2026-12-17 · Source: Epic A live-build fix & ACCEPTANCE.md (AC4/AC6)
  // Catches: untrimmed/missing caller context fields, broken fallbacks, or dropped abort signal when calling FilesMemoryIndexService
  it('forwards trimmed FilesCallerContext with fallbacks and meta.options.abort signal from SubconsciousMiddleware to filesMemoryIndex.readIndex', async () => {
    const emptyRecall = {
      retrieve: async (_q: string, renderedBudget: number) => ({
        status: 'ready', memoryEvidence: [], conversationEvidence: [],
        rendered: '', renderedCharacters: 0, renderedBudget, windowedDomains: [],
      }) as any,
    };

    // 1. Explicit trimmed fields + AbortController in meta.options.abort.
    const abortController = new AbortController();
    const readIndexPrimary = vi.fn(async () => null);
    const primaryState = makeChatState({
      threadId: '  thread-trimmed  ',
      conversationId: 'conv-ignored',
      agentId: '  agent-explicit  ',
      wsChannel: 'channel-ignored',
      jobId: '  job-99  ',
      options: { abort: abortController },
    });

    await subconscious.runSubconsciousMiddleware(primaryState, {
      includeObservations: true,
      multiDomainMemoryRecall: emptyRecall,
      filesMemoryIndex: { readIndex: readIndexPrimary },
    });

    expect(readIndexPrimary).toHaveBeenCalledTimes(1);
    expect(readIndexPrimary).toHaveBeenCalledWith({
      callerContext: {
        thread_id: 'thread-trimmed',
        agent_id: 'agent-explicit',
        job_id: 'job-99',
      },
      signal: abortController.signal,
    });

    // 2. Fallbacks: blank threadId -> conversationId, missing agentId -> resolveAgentIdentity(wsChannel), blank jobId omitted, direct AbortSignal.
    const directAbort = new AbortController();
    const readIndexFallback = vi.fn(async () => null);
    const fallbackState = makeChatState({
      threadId: '   ',
      conversationId: '  conv-fallback  ',
      agentId: undefined,
      wsChannel: 'heartbeat',
      jobId: '   ',
      options: { abort: directAbort.signal },
    });

    await subconscious.runSubconsciousMiddleware(fallbackState, {
      includeObservations: true,
      multiDomainMemoryRecall: emptyRecall,
      filesMemoryIndex: { readIndex: readIndexFallback },
    });

    expect(readIndexFallback).toHaveBeenCalledTimes(1);
    expect(readIndexFallback).toHaveBeenCalledWith({
      callerContext: {
        thread_id: 'conv-fallback',
        agent_id: 'heartbeat',
      },
      signal: directAbort.signal,
    });
  });

  // Story: SubconsciousMiddleware skips filesMemoryIndex.readIndex() entirely on remote support sessions
  // Asked: 2026-12-17 · Source: Epic A live-build fix & ACCEPTANCE.md (AC6)
  // Catches: unnecessary Sulla Files reads or stale fileMemoryIndexContext during remote support sessions
  it('skips filesMemoryIndex.readIndex() and clears stale fileMemoryIndexContext on remote support sessions', async () => {
    const emptyRecall = {
      retrieve: async (_q: string, renderedBudget: number) => ({
        status: 'ready', memoryEvidence: [], conversationEvidence: [],
        rendered: '', renderedCharacters: 0, renderedBudget, windowedDomains: [],
      }) as any,
    };

    const readIndexSupport = vi.fn(async () => 'SHOULD_NOT_BE_READ');
    const supportState = makeChatState({
      supportSessionId: 'support-session-456',
      fileMemoryIndexContext: 'STALE_PRIVATE_INDEX',
    });

    await subconscious.runSubconsciousMiddleware(supportState, {
      includeObservations: true,
      multiDomainMemoryRecall: emptyRecall,
      filesMemoryIndex: { readIndex: readIndexSupport },
    });

    expect(readIndexSupport).not.toHaveBeenCalled();
    expect((supportState.metadata as any).fileMemoryIndexContext).toBe('');

    // Whitespace-only supportSessionId is not an active support session and still performs the read.
    const readIndexBlankSupport = vi.fn(async () => `${ FilesMemoryIndexService.SOURCE_HEADER }\n- [Memory/sulla/ok.md](Memory/sulla/ok.md) — Active`);
    const normalState = makeChatState({ supportSessionId: '   ' });
    await subconscious.runSubconsciousMiddleware(normalState, {
      includeObservations: true,
      multiDomainMemoryRecall: emptyRecall,
      filesMemoryIndex: { readIndex: readIndexBlankSupport },
    });

    expect(readIndexBlankSupport).toHaveBeenCalledTimes(1);
    expect((normalState.metadata as any).fileMemoryIndexContext).toContain('Active');
  });
});

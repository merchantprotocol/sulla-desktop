// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, ipcMain: { handle: vi.fn(), on: vi.fn() }, safeStorage: {} };
});

const f = vi.hoisted(() => ({
  requestQuestion:               vi.fn(),
  resolveQuestionInChat:         vi.fn(),
  dismissOutdatedQuestionInChat: vi.fn(),
}));
vi.mock('@pkg/agent/services/DecisionService', () => ({
  decisionService: {
    requestQuestion:               f.requestQuestion,
    resolveQuestionInChat:         f.resolveQuestionInChat,
    dismissOutdatedQuestionInChat: f.dismissOutdatedQuestionInChat,
  },
}));

import { AskUserQuestionWorker } from '../../../tools/meta/ask_user_question';
import { metaToolManifests } from '../../../tools/meta/manifests';
import { FULL_AGENT_TOOL_NAMES } from '../../../tools/fullAgentTools';
import { toolDecisionPort, UnavailableToolDecisionPort } from '../../../tools/toolDecisionPort';
import { MCPServerHost } from '@pkg/main/MCPServerHost';
import { META_TOOL_CATEGORIES } from '../../../../../../services/sulla-workflows/src/metaToolCategories';

function mcpAskTool(metadata: Record<string, unknown> = {}, executionContext?: { thread_id?: string }) {
  const session = {
    state: {
      metadata: {
        threadId:  'mcp-thread-1',
        wsChannel: 'sulla-desktop',
        ...metadata,
      },
    },
    ...(executionContext ? { executionContext } : {}),
  };
  return (new MCPServerHost() as any).buildMcpServer(session)._registeredTools.ask_user_question;
}

describe('ask_user_question resolveAnsweredInChat (in-process, CLI, and native MCP)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toolDecisionPort.register(new UnavailableToolDecisionPort());
    f.requestQuestion.mockResolvedValue({ record: { id: 'q-created' }, reused: false });
    f.resolveQuestionInChat.mockResolvedValue({ settled: true });
    f.dismissOutdatedQuestionInChat.mockResolvedValue({ settled: true });
  });

  it('folds chat-sync into meta/ask_user_question without adding a new manifest tool name', () => {
    // risk: bundled-tools parity — introducing a new manifest name breaks pinned sulla-tools parity.
    const manifest = metaToolManifests.find(item => item.name === 'ask_user_question');
    expect(manifest).toBeDefined();
    expect(manifest?.schemaDef.questions.optional).toBe(true);
    expect(manifest?.schemaDef.resolveAnsweredInChat).toBeDefined();
    expect(metaToolManifests.some(item => item.name === 'resolve_question_in_chat')).toBe(false);
    expect(FULL_AGENT_TOOL_NAMES).not.toContain('resolve_question_in_chat');
    expect('resolve_question_in_chat' in META_TOOL_CATEGORIES).toBe(false);
  });

  it('stamps askedVia: ask_user_question when saving questions via both worker and MCP', async() => {
    // risk: producer allow-list — new ask_user_question cards must carry askedVia so non-ask producers stay excluded.
    const worker = new AskUserQuestionWorker();
    const workerRes = await worker.invoke(
      { questions: [{ question: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }] },
      { metadata: { threadId: 'worker-thread', wsChannel: 'sulla-desktop' } },
    );
    expect(workerRes.success).toBe(true);
    expect(f.requestQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'worker-thread',
        payload:        { askedVia: 'ask_user_question' },
      }),
      undefined,
    );

    const mcpRes = await mcpAskTool().handler(
      { questions: [{ question: 'Pick MCP?', options: [{ label: 'X' }] }] },
      {},
    );
    expect(mcpRes.isError).not.toBe(true);
    expect(f.requestQuestion).toHaveBeenLastCalledWith(
      expect.objectContaining({
        conversationId: 'mcp-thread-1',
        payload:        { askedVia: 'ask_user_question' },
      }),
      undefined,
    );
  });

  it('rejects empty calls and calls combining both questions and resolveAnsweredInChat on worker and MCP', async() => {
    // risk: ambiguous intent — a single tool call must either ask questions or resolve one answered in chat.
    const worker = new AskUserQuestionWorker();
    const state = { metadata: { threadId: 'verified-1', wsChannel: 'sulla-desktop' } };
    const both = {
      questions:             [{ question: 'Next?', options: [{ label: 'Yes' }] }],
      resolveAnsweredInChat: { decisionId: 'q-1', answerSummary: 'Option A' },
    };

    await expect(worker.invoke({}, state)).resolves.toMatchObject({ success: false });
    await expect(worker.invoke(both, state)).resolves.toMatchObject({ success: false });

    const mcpEmpty = await mcpAskTool().handler({}, {});
    expect(mcpEmpty.isError).toBe(true);
    const mcpBoth = await mcpAskTool().handler(both, {});
    expect(mcpBoth.isError).toBe(true);

    expect(f.requestQuestion).not.toHaveBeenCalled();
    expect(f.resolveQuestionInChat).not.toHaveBeenCalled();
  });

  it('rejects worker resolveAnsweredInChat without a verified session or on executionContext mismatch', async() => {
    // risk: authorization — resolveAnsweredInChat must bind strictly to verified session identity, never caller input.
    const resolveQuestionInChat = vi.fn().mockResolvedValue({ settled: true });
    const worker = new AskUserQuestionWorker({ resolveQuestionInChat });
    const payload = { resolveAnsweredInChat: { decisionId: 'q-1', answerSummary: 'Option B' } };

    await expect(worker.call(payload)).resolves.toMatchObject({ success: false });
    await expect(worker.invoke(payload, { metadata: {} })).resolves.toMatchObject({ success: false });
    await expect(worker.invoke(payload, { metadata: { threadId: '   ' } })).resolves.toMatchObject({ success: false });
    await expect(worker.callWithVerifiedSession(undefined, payload)).resolves.toMatchObject({ success: false });
    await expect(worker.callWithVerifiedSession('  ', payload)).resolves.toMatchObject({ success: false });

    worker.executionContext = { thread_id: 'other-thread' } as any;
    await expect(worker.callWithVerifiedSession('session-thread', payload)).resolves.toMatchObject({ success: false });
    expect(resolveQuestionInChat).not.toHaveBeenCalled();
  });

  it('binds worker resolveAnsweredInChat strictly to verified thread via invoke and callWithVerifiedSession without approval gating', async() => {
    // risk: authorization & liveness — resolving a chat-answered card must bind to verified thread and bypass approval gating.
    const requiresApproval = vi.fn(async() => true);
    const request = vi.fn();
    const resolveQuestionInChat = vi.fn().mockResolvedValue({ settled: true });
    toolDecisionPort.register({ requiresApproval, request, resolveQuestionInChat });

    const worker = new AskUserQuestionWorker({ resolveQuestionInChat });

    const viaInvoke = await worker.invoke(
      { resolveAnsweredInChat: { decisionId: 'q-1', answerSummary: 'Option B', threadId: 'spoofed' } },
      { metadata: { threadId: 'verified-thread-1', relayed: true } },
    );
    expect(viaInvoke).toMatchObject({ success: true });
    expect(resolveQuestionInChat).toHaveBeenCalledWith('verified-thread-1', {
      decisionId:    'q-1',
      answerSummary: 'Option B',
    });

    const viaCli = await worker.callWithVerifiedSession('verified-thread-2', {
      resolveAnsweredInChat: {
        decisionId: 'q-2',
        answers:    [{ question: 'Pick?', selected: ['Option B'] }],
      },
    });
    expect(viaCli).toMatchObject({ success: true });
    expect(resolveQuestionInChat).toHaveBeenLastCalledWith('verified-thread-2', {
      decisionId: 'q-2',
      answers:    [{ question: 'Pick?', selected: ['Option B'] }],
    });

    expect(requiresApproval).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('routes MCP resolveAnsweredInChat strictly through session threadId and enforces allowlist and refusal reporting', async() => {
    // risk: native MCP parity & authorization — Claude Code / Antigravity agents must resolve in-chat cards through MCP with strict session checks.
    const ok = await mcpAskTool({ threadId: 'claude-thread' }).handler(
      { resolveAnsweredInChat: { decisionId: 'q-mcp', answerSummary: 'Ship option B' } },
      {},
    );
    expect(ok.isError).not.toBe(true);
    expect(f.resolveQuestionInChat).toHaveBeenCalledWith('claude-thread', {
      decisionId:    'q-mcp',
      answerSummary: 'Ship option B',
    });

    // Missing threadId fails closed.
    const missingThread = await mcpAskTool({ threadId: '   ' }).handler(
      { resolveAnsweredInChat: { decisionId: 'q-mcp' } },
      {},
    );
    expect(missingThread.isError).toBe(true);

    // Narrow background agent without ask_user_question or exec fails closed.
    const restricted = await mcpAskTool({ threadId: 'bg-thread', allowedToolNames: ['memory/recall_index_lookup'] }).handler(
      { resolveAnsweredInChat: { decisionId: 'q-mcp' } },
      {},
    );
    expect(restricted.isError).toBe(true);

    // Backend refusal surfaces as isError: true with the reason.
    f.resolveQuestionInChat.mockResolvedValueOnce({
      settled: false,
      reason:  'Human-action task cards cannot be resolved from chat.',
    });
    const refused = await mcpAskTool({ threadId: 'claude-thread' }).handler(
      { resolveAnsweredInChat: { decisionId: 'q-task' } },
      {},
    );
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('Human-action task cards');
  });

  it('routes dismissOutdatedInChat strictly through verified session thread and enforces mutual exclusion', async() => {
    const manifest = metaToolManifests.find(item => item.name === 'ask_user_question');
    expect(manifest?.schemaDef.dismissOutdatedInChat).toBeDefined();

    const worker = new AskUserQuestionWorker();
    const state = { metadata: { threadId: 'verified-dismiss', wsChannel: 'sulla-desktop' } };
    await expect(worker.invoke({
      resolveAnsweredInChat: { decisionId: 'q-1' },
      dismissOutdatedInChat: { decisionId: 'q-2' },
    }, state)).resolves.toMatchObject({ success: false });

    const workerRes = await worker.invoke({
      dismissOutdatedInChat: { decisionId: 'q-old', reason: 'Superseded by newer turn' },
    }, state);
    expect(workerRes).toMatchObject({ success: true });
    expect(f.dismissOutdatedQuestionInChat).toHaveBeenCalledWith('verified-dismiss', {
      decisionId: 'q-old',
      reason:     'Superseded by newer turn',
    });

    const mcpRes = await mcpAskTool({ threadId: 'mcp-dismiss' }).handler(
      { dismissOutdatedInChat: { decisionId: 'q-mcp-old', reason: 'No longer needed' } },
      {},
    );
    expect(mcpRes.isError).not.toBe(true);
    expect(f.dismissOutdatedQuestionInChat).toHaveBeenCalledWith('mcp-dismiss', {
      decisionId: 'q-mcp-old',
      reason:     'No longer needed',
    });
  });
});

// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ResolveQuestionInChatWorker } from '../../../tools/meta/resolve_question_in_chat';
import { metaToolManifests } from '../../../tools/meta/manifests';
import { FULL_AGENT_TOOL_NAMES } from '../../../tools/fullAgentTools';
import { toolDecisionPort } from '../../../tools/toolDecisionPort';
import { META_TOOL_CATEGORIES } from '../../../../../../services/sulla-workflows/src/metaToolCategories';

describe('meta/resolve_question_in_chat tool', () => {
  const resolveQuestionInChat = vi.fn();

  beforeEach(() => {
    resolveQuestionInChat.mockReset();
    resolveQuestionInChat.mockResolvedValue({ settled: true });
  });

  it('is registered in meta manifests, full agent tools, and workflow meta tool categories', () => {
    // risk: discoverability — every agent runner must be able to resolve and invoke meta/resolve_question_in_chat.
    const manifest = metaToolManifests.find(item => item.name === 'resolve_question_in_chat');
    expect(manifest).toBeDefined();
    expect(manifest?.category).toBe('meta');
    expect(FULL_AGENT_TOOL_NAMES).toContain('resolve_question_in_chat');
    expect(META_TOOL_CATEGORIES.resolve_question_in_chat).toBe('meta');
  });

  it('rejects direct call, missing invoke session, missing verified session, and executionContext thread mismatch', async() => {
    // risk: authorization — caller identity must come exclusively from a verified graph/session, never caller input.
    const worker = new ResolveQuestionInChatWorker({ resolveQuestionInChat });

    await expect(worker.call({ decisionId: 'q-1' })).resolves.toMatchObject({ success: false });
    await expect(worker.invoke({ decisionId: 'q-1' }, { metadata: {} })).resolves.toMatchObject({ success: false });
    await expect(worker.invoke({ decisionId: 'q-1' }, { metadata: { threadId: '   ' } })).resolves.toMatchObject({ success: false });
    await expect(worker.callWithVerifiedSession(undefined, { decisionId: 'q-1' })).resolves.toMatchObject({ success: false });
    await expect(worker.callWithVerifiedSession('  ', { decisionId: 'q-1' })).resolves.toMatchObject({ success: false });

    worker.executionContext = { thread_id: 'other-thread' } as any;
    await expect(worker.callWithVerifiedSession('session-thread', { decisionId: 'q-1' })).resolves.toMatchObject({ success: false });
    expect(resolveQuestionInChat).not.toHaveBeenCalled();
  });

  it('binds strictly to the verified session thread via invoke and callWithVerifiedSession and bypasses approval gating', async() => {
    // risk: authorization & liveness — resolving a chat-answered card must bind to the verified thread and never recursively request approval.
    const requiresApproval = vi.fn(async() => true);
    const request = vi.fn();
    toolDecisionPort.register({ requiresApproval, request, resolveQuestionInChat });

    const worker = new ResolveQuestionInChatWorker({ resolveQuestionInChat });
    const longSummary = `  ${ 'A'.repeat(1_100) }  `;

    const viaInvoke = await worker.invoke(
      { decisionId: 'q-1', answerSummary: longSummary },
      { metadata: { threadId: 'verified-thread-1', relayed: true } },
    );
    expect(viaInvoke).toMatchObject({ success: true });
    expect(resolveQuestionInChat).toHaveBeenCalledWith('verified-thread-1', {
      decisionId:    'q-1',
      answerSummary: 'A'.repeat(1_000),
    });

    const viaCli = await worker.callWithVerifiedSession('verified-thread-2', {
      decisionId: 'q-2',
      answers:    [{ question: 'Pick?', selected: ['Option B'] }],
    });
    expect(viaCli).toMatchObject({ success: true });
    expect(resolveQuestionInChat).toHaveBeenLastCalledWith('verified-thread-2', {
      decisionId: 'q-2',
      answers:    [{ question: 'Pick?', selected: ['Option B'] }],
    });

    expect(requiresApproval).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('surfaces backend refusal reasons cleanly without claiming settlement', async() => {
    // risk: error reporting — when the backend refuses (e.g. task card or no human reply), the tool returns success: false with the reason.
    resolveQuestionInChat.mockResolvedValueOnce({ settled: false, reason: 'Human-action task cards cannot be resolved from chat.' });
    const worker = new ResolveQuestionInChatWorker({ resolveQuestionInChat });

    const res = await worker.callWithVerifiedSession('verified-thread-1', { decisionId: 'q-task' });
    expect(res).toMatchObject({
      success: false,
      result:  'Human-action task cards cannot be resolved from chat.',
    });
  });
});

// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/agent/tools/base', () => ({ BaseTool: class {} }));
const f = vi.hoisted(() => ({ requestQuestion: vi.fn(), emit: vi.fn() }));
vi.mock('@pkg/agent/services/DecisionService', () => ({ decisionService: { requestQuestion: f.requestQuestion } }));
vi.mock('@pkg/agent/services/WebSocketClientService', () => ({ getWebSocketClientService: vi.fn() }));

import { AskUserQuestionWorker } from '@pkg/agent/tools/meta/ask_user_question';
import { formatQuestionResolution, QuestionReceiptPolicy } from '@pkg/agent/tools/meta/askUserQuestionShared';
import { metaToolManifests } from '@pkg/agent/tools/meta/manifests';
const questions = [{ question: 'Choose?', options: [{ label: 'A' }, { label: 'B' }] }];
function worker(): any { const value = new AskUserQuestionWorker() as any; value.state = { metadata: { threadId: 'tool-thread', wsChannel: 'sulla-desktop' } }; value.emitMessage = f.emit; return value }
beforeEach(() => { vi.clearAllMocks(); f.requestQuestion.mockResolvedValue({ record: { id: 'tool-question' }, reused: false }); f.emit.mockResolvedValue(true) });
describe('the in-process question tool', () => {
  it('offers parent answering only when a live agent appears in the resolved chain', () => {
    // risk: user guidance — a top-level agent must not be told a nonexistent launch parent can answer.
    const policy = new QuestionReceiptPolicy();

    expect(policy.parentMayAnswer({})).toBe(false);
    expect(policy.parentMayAnswer({ route: { authority: 'any', chain: [{ kind: 'human' }], holderIndex: 0 } as any })).toBe(false);
    expect(policy.parentMayAnswer({ route: { authority: 'any', chain: [{ kind: 'agent' }, { kind: 'human' }], holderIndex: 0 } as any })).toBe(true);
  });

  it('saves a persistent question without waiting on the old timeout', async() => {
    // risk: liveness — a saved question must not park the asking agent while the user decides.
    const result = await worker()._validatedCall({ questions, timeoutMs: 1 });
    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('tool-question');
    expect(result.responseString).toContain('remains open until answered or dismissed');
    expect(f.requestQuestion).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'tool-thread', questions: [expect.objectContaining({ question: 'Choose?', options: questions[0].options })] }), undefined);
  });
  it('passes the verified worker job/task identity to durable question creation', async() => {
    // risk: orphaned decisions — an inbox question must retain the task identity needed to expire it after its asker exits.
    const tool = worker();
    tool.executionContext = { agent_id: 'test-implementer', job_id: 'job-1', task_index: 2 };

    await tool._validatedCall({ questions });

    expect(f.requestQuestion).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'tool-thread' }), undefined, {
      asker: { agentId: 'test-implementer', jobId: 'job-1', taskIndex: 2 },
    });
  });
  it('does not emit a second card for an exact repeat', async() => {
    f.requestQuestion.mockResolvedValue({ record: { id: 'tool-question' }, reused: true });
    await worker()._validatedCall({ questions }); expect(f.emit).not.toHaveBeenCalled();
  });
  it('keeps the saved receipt if transcript notification fails', async() => {
    // risk: user guidance — the agent must point the human at the chat card and Decide, never the removed For You dock.
    f.emit.mockResolvedValue(false);
    const receipt = (await worker()._validatedCall({ questions })).responseString;
    expect(receipt).toContain('tool-question');
    expect(receipt).toContain('in this chat and in Decide');
    expect(receipt).toContain('the human is the available answerer');
    expect(receipt).not.toMatch(/for you/i);
  });
  it('reports the direct-parent route and allows every saved ancestor to answer', async() => {
    // risk: routing integrity — delegated askers must be told where their card went and must not be told only the human can answer.
    f.requestQuestion.mockResolvedValue({ record: { id: 'tool-question', route: { authority: 'any', chain: [{ kind: 'agent' }, { kind: 'human' }] } } });
    const receipt = (await worker()._validatedCall({ questions })).responseString;

    expect(receipt).toContain('direct parent’s chat');
    expect(receipt).toContain('Any ancestor agent in the asker’s parent chain or the human may answer');
  });
  it('tells the agent an unanswered question stays open in the chat and Decide, never that it was answered', () => {
    // risk: consent — a timeout must not read as an answer, and must not send the human to the removed For You dock.
    const text = formatQuestionResolution(questions, { status: 'timed_out' } as any, 5000);
    expect(text).toContain('in this chat and in Decide');
    expect(text).toContain('not an answer or consent');
    expect(text).not.toMatch(/for you/i);
  });
  it('advertises the question tool as saving cards in the chat and Decide', () => {
    // risk: user guidance — every surface the model reads to choose this tool names where the request lives.
    const manifest = metaToolManifests.find(item => item.name === 'ask_user_question');
    for (const description of [manifest?.description ?? '', new AskUserQuestionWorker().description]) {
      expect(description).toContain('direct parent’s thread');
      expect(description).toContain('in Decide');
      expect(description).not.toMatch(/for you/i);
    }
  });
  it('rejects malformed questions before creating a durable record', async() => {
    expect((await worker()._validatedCall({ questions: [] })).successBoolean).toBe(false);
    expect(f.requestQuestion).not.toHaveBeenCalled();
  });
});

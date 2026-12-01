// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/agent/tools/base', () => ({ BaseTool: class {} }));
const f = vi.hoisted(() => ({ requestQuestion: vi.fn(), emit: vi.fn(), readJob: vi.fn() }));
vi.mock('@pkg/agent/services/DecisionService', () => ({ decisionService: { requestQuestion: f.requestQuestion } }));
vi.mock('@pkg/agent/app/Providers/AgentJobServiceProvider', () => ({ agentJobProvider: { jobs: { job: f.readJob } } }));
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
    const result = await worker()._validatedCall({ questions, timeoutMs: 1 });
    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('tool-question');
    expect(result.responseString).toContain('remains open until answered or dismissed');
    expect(f.requestQuestion).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'tool-thread', questions: [expect.objectContaining({ question: 'Choose?', options: questions[0].options })] }), undefined);
  });
  it('passes only corroborated server-held custody to the card builder', async() => {
    // risk: model-controlled identity retargeting a private answer
    const askerCustody = { jobId: 'runtime-job', taskIndex: 0, threadId: 'tool-thread', generation: 2 };
    const value = worker();
    value.state.metadata.modelDecisionTask = askerCustody;
    f.readJob.mockResolvedValue({ jobId: askerCustody.jobId, status: 'running',
      tasks: [{ status: 'running', threadId: askerCustody.threadId, generation: askerCustody.generation }] });
    await value._validatedCall({ questions, askerCustody: { ...askerCustody, jobId: 'from-tool-input' } });
    expect(f.requestQuestion).toHaveBeenCalledWith(expect.objectContaining({ askerCustody }), undefined);
  });

  it('does not create a card from a stale delegated runtime', async() => {
    // risk: a prior generation creating a decision owned by its replacement
    const value = worker();
    value.state.metadata.modelDecisionTask = { jobId: 'runtime-job', taskIndex: 0, threadId: 'tool-thread', generation: 1 };
    f.readJob.mockResolvedValue({ jobId: 'runtime-job', status: 'running',
      tasks: [{ status: 'running', threadId: 'tool-thread', generation: 2 }] });
    await expect(value._validatedCall({ questions })).rejects.toThrow('no longer owns');
    expect(f.requestQuestion).not.toHaveBeenCalled();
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
    expect(receipt).not.toMatch(/for you/i);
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
      expect(description).toContain('in this chat and in Decide');
      expect(description).not.toMatch(/for you/i);
    }
  });
  it('rejects malformed questions before creating a durable record', async() => {
    expect((await worker()._validatedCall({ questions: [] })).successBoolean).toBe(false);
    expect(f.requestQuestion).not.toHaveBeenCalled();
  });
});

// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';

import { afterEach, describe, expect, it, vi } from 'vitest';

import builtinAgentDefinitions from '../../../builtinAgents/builtin-agents.json';
import { createCodexService } from '../../../languagemodels/CodexService';
import { systemPromptFromMessages } from '../../../languagemodels/cliSystemPromptFile';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../languagemodels/ProviderExecutionTransport', () => ({
  getProviderExecutionTransport: vi.fn(), requireBrokeredContainerAuth: () => ({}), requireContainerToolConfig: () => ({}),
}));

const builtinAgents = Array.isArray(builtinAgentDefinitions)
  ? builtinAgentDefinitions
  : Object.values((builtinAgentDefinitions as any).agents ?? builtinAgentDefinitions);
const codingManager = builtinAgents.find((agent: any) => agent.slug === 'coding-manager');

afterEach(() => vi.restoreAllMocks());

describe('Codex system prompt placement', () => {
  // Story: Jonathon can compare independent fresh chats with byte-identical stable instructions and distinct synthetic user tails
  // Asked: 2026-12-11 · Source: Product Owner stable-prefix-only verification direction
  // Catches: conversation-specific data leaking into the stable system prefix or one independent chat reusing another chat's tail
  it('serializes byte-identical stable instructions and separate tails for independent synthetic chats', async() => {
    const stableSystem = 'Synthetic stable instructions with a fixed tool schema digest: tool-schema-v1.';
    const first = [
      { role: 'system', content: stableSystem },
      { role: 'user', content: 'SYNTHETIC_TAIL_ALPHA' },
    ] as any;
    const second = [
      { role: 'system', content: stableSystem },
      { role: 'user', content: 'SYNTHETIC_TAIL_BRAVO' },
    ] as any;
    const firstService = createCodexService('gpt-6-luna') as any;
    const secondService = createCodexService('gpt-6-luna') as any;

    const firstInstructions = systemPromptFromMessages(first);
    const secondInstructions = systemPromptFromMessages(second);
    const firstTranscript = firstService.serializeFullTranscript(first);
    const secondTranscript = secondService.serializeFullTranscript(second);

    expect(Buffer.from(firstInstructions)).toEqual(Buffer.from(secondInstructions));
    expect(firstInstructions).toBe(stableSystem);
    expect(firstTranscript).toContain('SYNTHETIC_TAIL_ALPHA');
    expect(firstTranscript).not.toContain('SYNTHETIC_TAIL_BRAVO');
    expect(secondTranscript).toContain('SYNTHETIC_TAIL_BRAVO');
    expect(secondTranscript).not.toContain('SYNTHETIC_TAIL_ALPHA');
    expect(firstTranscript).not.toContain(stableSystem);
    expect(secondTranscript).not.toContain(stableSystem);
  });

  it('keeps a spawned agent prompt in system instructions and out of the first user input', async() => {
    // risk: duplicate manager instructions inflate Codex context and trigger rate limits
    const agentPrompt = codingManager.prompt.trim();

    const state = { metadata: { agentId: 'coding-manager', threadId: 'b5-prompt-placement' }, messages: [] } as any;
    const messages = [
      { role: 'system', content: agentPrompt },
      { role: 'user', content: 'Run the assigned task.' },
    ] as any;
    const service = createCodexService('gpt-6-luna') as any;
    const systemInstructions = systemPromptFromMessages(messages);
    const { prefix } = await service.buildUserMessageContextPrefix(state, {
      convId: 'b5-prompt-placement',
      isNewSession: true,
    });
    const transcript = service.serializeFullTranscript(messages);
    const firstUserInput = `${ prefix }\n\n${ transcript }`;

    expect(systemInstructions).toContain(agentPrompt);
    expect(firstUserInput).not.toContain(agentPrompt);
  });
});

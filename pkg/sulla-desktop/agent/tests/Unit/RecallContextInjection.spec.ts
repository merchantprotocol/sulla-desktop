// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { tmpdir } from 'node:os';

import { describe, expect, it, vi } from 'vitest';
import { GrokService } from '../../languagemodels/GrokService';
import { BaseNode } from '../../nodes/BaseNode';
import { prepareProviderMessages } from '../../nodes/contextBudget';
import type { ChatMessage } from '../../languagemodels/BaseLanguageModel';
import type { BaseThreadState, NodeResult } from '../../nodes/Graph';

// BaseNode's static import graph reaches Electron-only modules (e.g. services/VaultKeyService, ChatArtifactService).
// Headless CI has no Electron binary, so mock the package the same way the other agent specs do.
vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

class ContextInjectionNode extends BaseNode {
  constructor() { super('test-context', 'test-context'); }
  async execute(state: BaseThreadState): Promise<NodeResult<BaseThreadState>> { return { state, decision: { type: 'next' } }; }
  inject(state: BaseThreadState): void { this.injectSubconsciousAssistantContext(state); }
}

class GrokContinuation extends GrokService {
  constructor() {
    super({ id: 'grok', model: 'fixture', baseUrl: 'https://example.invalid', apiKey: 'synthetic' }, true);
  }

  input(messages: ChatMessage[]): unknown[] {
    return this.transformToResponsesAPI(this.buildRequestBody(messages, {})).input;
  }
}

describe('subconscious context injection', () => {
  it('keeps native tool calls adjacent to their results during follow-up requests', () => {
    const request: ChatMessage = { role: 'user', content: 'Check the current status' };
    const toolCall: ChatMessage = {
      role:    'assistant',
      content: [
        { type: 'text', text: 'I’ll check the status.' },
        { type: 'tool_use', id: 'status', name: 'status', input: {} },
      ],
    };
    const toolResult: ChatMessage = {
      role:    'user',
      content: [{ type: 'tool_result', tool_use_id: 'status', content: 'The work is complete' }],
    };
    const state = {
      metadata: { brainMemoryContext: '[memory:42] durable fact' },
      messages: [request, toolCall, toolResult],
    } as unknown as BaseThreadState;
    const node = new ContextInjectionNode();

    node.inject(state);
    node.inject(state);

    const input = new GrokContinuation().input(state.messages);
    expect(input).toEqual([
      expect.objectContaining({ role: 'assistant', content: expect.stringContaining('<brain_memory>') }),
      request,
      { role: 'assistant', content: 'I’ll check the status.' },
      { type: 'function_call', call_id: 'status', name: 'status', arguments: '{}' },
      { type: 'function_call_output', call_id: 'status', output: 'The work is complete' },
    ]);
    // If old context needs to be evicted, the latest result still travels with its call.
    expect(prepareProviderMessages(state.messages, 1).messages).toEqual([toolCall, toolResult]);
  });

  it('preserves a pending tool exchange even when the original user message is no longer present', () => {
    const state = {
      metadata: { brainMemoryContext: '[memory:42] durable fact' },
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call', name: 'status', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'Complete' }] },
      ],
    } as unknown as BaseThreadState;
    const exchange = state.messages.slice();

    new ContextInjectionNode().inject(state);

    expect(state.messages.slice(1)).toEqual(exchange);
  });

  it('keeps brain memory and support controls, but never injects prior-conversation recall', () => {
    // risk: memory/control context — removing historical recall must not remove brain recall or support-session restrictions.
    const state = {
      metadata: {
        brainMemoryContext: '[memory:42] durable fact',
        supportContext: 'Only use support tools.',
        conversationContext: 'historical content must not be injected',
      },
      messages: [{ role: 'user', content: 'Help' }],
    } as unknown as BaseThreadState;

    new ContextInjectionNode().inject(state);

    const injected = state.messages.filter((message: any) => message.metadata?.source === 'subconscious_context') as any[];
    expect(injected).toHaveLength(1);
    expect(injected[0].content).toContain('<brain_memory>\n[memory:42] durable fact\n</brain_memory>');
    expect(injected[0].content).toContain('<support_context>\nOnly use support tools.\n</support_context>');
    expect(injected[0].content).not.toContain('historical content');
    expect(injected[0].content).not.toContain('<conversation_context>');
  });
});

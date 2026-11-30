// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { CodexConversationMessageLogger } from '../../../languagemodels/codexToolEvents';

describe('CodexConversationMessageLogger', () => {
  // risk: data accuracy — a completed Codex message is persisted once, between neighboring tool work rows.
  it('logs completed assistant messages and reasoning summaries once, in provider order', () => {
    const logged: Array<{ conversationId: string; role: string; content: string }> = [];
    const logMessage = vi.fn((conversationId: string, role: 'assistant', content: string) => {
      logged.push({ conversationId, role, content });
    });
    const writer = new CodexConversationMessageLogger('child-conversation', { logMessage });
    const events = [
      { type: 'item.started', item: { id: 'message-1', type: 'agent_message' } },
      { type: 'item.delta', item_id: 'message-1', delta: 'The repository is clean.' },
      { type: 'item.completed', item: { id: 'message-1', type: 'agent_message', text: 'The repository is clean.' } },
      { type: 'item.completed', item: { id: 'message-1', type: 'agent_message', text: 'The repository is clean.' } },
      { id: 'legacy-message-1', msg: { type: 'agent_message_delta', delta: 'Legacy stream delta.' } },
      { id: 'legacy-message-1', msg: { type: 'agent_message', message: 'Legacy completed message.' } },
      {
        type: 'item.completed',
        item: {
          id: 'reasoning-1', type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'The transcript writer was not called for Codex prose.' }],
          content: [{ type: 'reasoning_text', text: 'SYNTHETIC_PRIVATE_REASONING_BODY' }],
        },
      },
      { type: 'item.started', item: { id: 'command-1', type: 'command_execution', command: 'printf SYNTHETIC_COMMAND_SECRET' } },
      { type: 'item.completed', item: { id: 'command-1', type: 'command_execution', command: 'printf SYNTHETIC_COMMAND_SECRET', aggregated_output: 'ok' } },
      { type: 'item.completed', item: { id: 'message-2', type: 'agent_message', text: 'The regression spec now covers message persistence.' } },
    ];

    for (const event of events) writer.recordProviderEvent(event);

    expect(logMessage.mock.calls).toEqual([
      ['child-conversation', 'assistant', 'The repository is clean.'],
      ['child-conversation', 'assistant', 'Legacy completed message.'],
      ['child-conversation', 'assistant', 'The transcript writer was not called for Codex prose.'],
      ['child-conversation', 'assistant', 'The regression spec now covers message persistence.'],
    ]);
    expect(logged).toEqual([
      { conversationId: 'child-conversation', role: 'assistant', content: 'The repository is clean.' },
      { conversationId: 'child-conversation', role: 'assistant', content: 'Legacy completed message.' },
      { conversationId: 'child-conversation', role: 'assistant', content: 'The transcript writer was not called for Codex prose.' },
      { conversationId: 'child-conversation', role: 'assistant', content: 'The regression spec now covers message persistence.' },
    ]);
    expect(JSON.stringify(logged)).not.toContain('SYNTHETIC_PRIVATE_REASONING_BODY');
    expect(JSON.stringify(logged)).not.toContain('SYNTHETIC_COMMAND_SECRET');
  });

  // risk: data accuracy — missing conversation association must not create detached transcript messages.
  it('does not write messages without a conversation id', () => {
    const logMessage = vi.fn();
    const writer = new CodexConversationMessageLogger(undefined, { logMessage });

    writer.recordProviderEvent({ type: 'item.completed', item: { id: 'message-1', type: 'agent_message', text: 'not associated' } });

    expect(logMessage).not.toHaveBeenCalled();
  });
});

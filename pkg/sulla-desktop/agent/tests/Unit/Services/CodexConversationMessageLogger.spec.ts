// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { ConversationHistoryModel } from '../../../database/models/ConversationHistoryModel';
import { CodexConversationMessageLogger } from '../../../languagemodels/codexToolEvents';
import { SullaLogger } from '../../../services/SullaLogger';

describe('CodexConversationMessageLogger', () => {
  // risk: data accuracy — a completed Codex message is persisted once, between neighboring tool work rows.
  it('logs completed assistant messages and reasoning summaries once, in provider order', () => {
    const logged: Array<{ conversationId: string; role: string; content: string; kind?: string }> = [];
    const logMessage = vi.fn((conversationId: string, role: 'assistant', content: string, kind?: 'reasoning') => {
      logged.push({ conversationId, role, content, ...(kind ? { kind } : {}) });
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
      ['child-conversation', 'assistant', 'The transcript writer was not called for Codex prose.', 'reasoning'],
      ['child-conversation', 'assistant', 'The regression spec now covers message persistence.'],
    ]);
    expect(logged).toEqual([
      { conversationId: 'child-conversation', role: 'assistant', content: 'The repository is clean.' },
      { conversationId: 'child-conversation', role: 'assistant', content: 'Legacy completed message.' },
      { conversationId: 'child-conversation', role: 'assistant', content: 'The transcript writer was not called for Codex prose.', kind: 'reasoning' },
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

  // risk: data accuracy — reasoning summaries must project as thinking entries without becoming assistant prose.
  it('persists Codex reasoning with the transcript reader discriminator', async() => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'sulla-codex-reasoning-log-'));
    const previousHome = process.env.SULLA_HOME_DIR;
    const updateActivity = vi.spyOn(ConversationHistoryModel, 'updateActivity').mockResolvedValue(undefined);
    const appends: Array<{ filePath: string; contents: string }> = [];
    process.env.SULLA_HOME_DIR = home;
    try {
      const logger = new SullaLogger({ append: (filePath, contents) => appends.push({ filePath, contents }) });
      const writer = new CodexConversationMessageLogger('child-conversation', {
        logMessage: (conversationId, role, content, kind) => logger.logMessage(conversationId, role, content, kind),
      });

      writer.recordProviderEvent({ type: 'item.completed', item: { id: 'reasoning-1', type: 'reasoning', summary: 'Check the implementation boundary.' } });
      // VM Codex completed items are assembled into reply text and logged by BaseNode through this normal assistant-message path.
      logger.logMessage('vm-child-conversation', 'assistant', 'VM Codex completed output.');

      const jsonlWrites = appends.filter(entry => entry.filePath.endsWith('.jsonl'));
      const events = jsonlWrites.map(entry => JSON.parse(entry.contents));
      const reasoningEvent = events.find(event => event.content === 'Check the implementation boundary.');
      const vmAssistantEvent = events.find(event => event.content === 'VM Codex completed output.');
      expect(reasoningEvent).toMatchObject({
        type: 'message', role: 'assistant', kind: 'reasoning', content: 'Check the implementation boundary.',
      });
      expect(Object.keys(reasoningEvent).sort()).toEqual(['content', 'kind', 'role', 'ts', 'type']);
      expect(vmAssistantEvent).toMatchObject({ type: 'message', role: 'assistant', content: 'VM Codex completed output.' });
      expect(vmAssistantEvent).not.toHaveProperty('kind');
    } finally {
      updateActivity.mockRestore();
      if (previousHome === undefined) delete process.env.SULLA_HOME_DIR;
      else process.env.SULLA_HOME_DIR = previousHome;
      await rm(home, { recursive: true, force: true });
    }
  });

});

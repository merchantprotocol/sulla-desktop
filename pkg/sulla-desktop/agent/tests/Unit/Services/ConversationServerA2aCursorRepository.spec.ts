// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationServerA2aCursorRepository, type ConversationServerA2aCursorSettings } from '../../../services/ConversationServerA2aCursorRepository';

class MemoryCursorSettings implements ConversationServerA2aCursorSettings {
  readonly values = new Map<string, unknown>();
  async get(property: string, defaultValue: unknown = null): Promise<unknown> {
    return this.values.has(property) ? this.values.get(property) : defaultValue;
  }
  async set(property: string, value: unknown, cast?: string): Promise<void> {
    if (cast !== 'json') throw new Error('A2A cursor writes must use JSON settings');
    this.values.set(property, JSON.parse(JSON.stringify(value)));
  }
}

describe('ConversationServerA2aCursorRepository', () => {
  it('keeps channel cursors independent and restores bounded dedupe and local-thread ledgers after repository recreation', async() => { // risk: lost delivery or duplicate cross-channel turns after restart
    const settings = new MemoryCursorSettings();
    const first = new ConversationServerA2aCursorRepository(settings, 2, 2);
    await first.initialize('server-a', 'channel-a', 0);
    await first.advance('server-a', 'channel-a', 1, 'cloud-1');
    await first.advance('server-a', 'channel-a', 2, 'cloud-2');
    await first.advance('server-a', 'channel-a', 3, 'cloud-3');
    await first.rememberLocalThreadParticipant('server-a', 'channel-a', {
      threadRootId: 'root-a',
      registrationId: 'registration-a',
      localAgentId: 'agent-a',
    });

    const afterRestart = new ConversationServerA2aCursorRepository(settings, 2, 2);
    const channelA = await afterRestart.load('server-a', 'channel-a');
    const channelB = await afterRestart.load('server-a', 'channel-b');

    expect(channelA).toMatchObject({ lastProcessedSeq: 3, processedCloudMessageIds: ['cloud-2', 'cloud-3'] });
    expect(channelB).toBeNull();
    expect(await afterRestart.localThreadParticipants('server-a', 'channel-a', 'root-a')).toEqual([{
      threadRootId: 'root-a',
      registrationId: 'registration-a',
      localAgentId: 'agent-a',
    }]);
  });
});
